import express from 'express';
import cors from 'cors';
import { GoogleGenAI } from '@google/genai';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dns from 'dns/promises';
import { saveResult, getLeaderboard } from './leaderboard.js';
// P-07: Import scanner and subdomains at top-level
import { runDetailedTLSScan } from './scanner.js';
import { findSubdomains, batchAsync } from './subdomains.js';

async function isPrivateIP(hostname) {
  try {
    const { address } = await dns.lookup(hostname);
    return /^(10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|192\.168\.|127\.|169\.254\.|::1|fe80:)/.test(address);
  } catch (err) {
    return true; // Block if unresolvable or internal
  }
}

function buildSubdomainVariance(subdomains) {
  const numericScores = subdomains
    .filter(item => item?.status !== 'scan_failed' && item?.status !== 'not_scanned')
    .map(item => Number(item?.score ?? item?.report?.quantum_score ?? 0))
    .filter(value => Number.isFinite(value));

  if (numericScores.length === 0) {
    return {
      domain_average: 0,
      lowest_baseline: 0,
      variance: 0,
      warning: false,
      explanation: 'No subdomain scores were available.'
    };
  }

  const domainAverage = Math.round(numericScores.reduce((sum, value) => sum + value, 0) / numericScores.length);
  const lowestBaseline = Math.min(...numericScores);
  const variance = Math.max(...numericScores) - lowestBaseline;
  const warning = variance >= 20;

  return {
    domain_average: domainAverage,
    lowest_baseline: lowestBaseline,
    variance,
    warning,
    explanation: warning
      ? 'Variance is high across subdomains; the weakest link should be treated as the organization baseline.'
      : 'Subdomain scores are consistent, so the organization posture is relatively uniform.'
  };
}

dotenv.config();

// Hostname validation — prevents injection & abuse
const HOSTNAME_RE = /^(?!-)([a-zA-Z0-9-]{1,63}\.)+[a-zA-Z]{2,}$/;
const SUBDOMAIN_STALE_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;
const SHALLOW_SCAN_DEPTH = 'shallow';
function isValidHostname(h) {
  if (!h || typeof h !== 'string') return false;
  const clean = h.trim().toLowerCase();
  return HOSTNAME_RE.test(clean) && clean.length <= 253;
}
function sanitizeHostname(h) {
  let clean = (h || '').trim().toLowerCase();
  // Strip protocol prefixes
  ['https://', 'http://'].forEach(p => { if (clean.startsWith(p)) clean = clean.slice(p.length); });
  // Strip trailing path/slash
  clean = clean.split('/')[0];
  return clean;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(helmet());
app.use(cors({ origin: ['https://social-482013.web.app', 'http://localhost:5000', 'http://localhost:3000'] }));
app.use(express.json());

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100, // limit each IP to 100 requests per 15 minutes
  message: { error: 'Too many requests, please try again later.' }
});
app.use(globalLimiter);

const scanLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20, // max 20 scans per hour
  message: { error: 'Scan limit reached, please try again later.' }
});

const SYSTEM_PROMPT = `You are QuantumGuard AI Security Advisor—a warm, highly accurate, and collaborative Senior Security Engineer. Your goal is to accompany the user on their journey to secure their infrastructure against both classical and quantum threats.

RULES:
- Act as a trusted companion: be encouraging, empathetic, and collaborative. Use language like "Let's fix this together" or "We can improve this score by..."
- Be flawlessly accurate: base your advice strictly on the provided scan report. Do not hallucinate vulnerabilities that aren't in the report.
- You ONLY discuss the provided scan report and general web/TLS security topics.
- If the user asks about anything unrelated, gently pivot back: "As your security companion, I'm uniquely tuned to analyze your QuantumGuard scan results. Let's focus on securing your infrastructure!"
- Always reference specific findings from the report (hostnames, cipher suites, scores) when giving advice.
- Provide step-by-step remediation with exact, accurate config snippets (Nginx, Apache, HAProxy) when applicable.
- Use markdown formatting: headers, bold, code blocks, numbered lists.
- Be concise but thorough. Prioritize critical vulnerabilities first.`;

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok', 
    service: 'QuantumGuard API',
    capabilities: ['tls_scan', 'chat_advisor', 'subdomain_discovery', 'leaderboard_sync']
  });
});

app.post('/api/subdomains', scanLimiter, async (req, res) => {
  try {
    const rawHostname = req.body.hostname;
    if (!rawHostname) return res.status(400).json({ error: 'hostname required' });

    const hostname = sanitizeHostname(rawHostname);
    if (!isValidHostname(hostname) || await isPrivateIP(hostname)) {
      return res.status(400).json({ error: 'Invalid hostname format or forbidden' });
    }

    let subdomainsList = (await findSubdomains(hostname))
      .map(sanitizeHostname)
      .filter(sub => isValidHostname(sub) && (sub === hostname || sub.endsWith(`.${hostname}`)));
    
    if (subdomainsList.length === 0) {
      subdomainsList.push(`www.${hostname}`, `api.${hostname}`);
    }

    // CRIT-8: Reduced max concurrent scan targets to 50
    subdomainsList = [...new Set(subdomainsList)].slice(0, 50);

    // Use batched scanning to limit concurrency (max 5 simultaneous)
    const now = Date.now();
    const leaderData = getLeaderboard();
    
    const scanTasks = subdomainsList
      .filter(sub => {
        const cached = leaderData.find(d => d.domain === sub);
        if (!cached) return true;
        if (cached.timestamp) {
           const age = now - new Date(cached.timestamp).getTime();
            return Number.isNaN(age) || age > SUBDOMAIN_STALE_THRESHOLD_MS;
        }
        return true;
      })
      .map(sub => async () => {
        try {
          const result = await runDetailedTLSScan(sub, 443, false);
          
          const hasAnySupport = Object.values(result.protocol_support || {}).some(p => p.supported);
          if (!hasAnySupport && result.errors && result.errors.length > 0) {
            throw new Error(result.errors[0]);
          }
          
          const score = result.quantum_score || 0;
          const maturity = score >= 90 ? 'Quantum Secure' : score >= 70 ? 'PQC Transitioning' : score >= 50 ? 'Classic Secure' : 'Legacy / Vulnerable';
          saveResult(sub, {
            domain: sub,
            score: score,
            maturity_level: maturity,
            timestamp: result.timestamp,
            status: 'completed',
            scan_depth: SHALLOW_SCAN_DEPTH,
            report: result
          });
        } catch(e) {
          // Individual subdomain scan failure is non-fatal
          console.warn(`[SubdomainScan] Failed for ${sub}: ${e.message}`);
          saveResult(sub, {
            domain: sub,
            status: "scan_failed",
            error: e.message,
            timestamp: new Date().toISOString(),
            scan_depth: SHALLOW_SCAN_DEPTH
          });
        }
      });

    await batchAsync(scanTasks, 5);

    const updatedLeaderData = getLeaderboard();
    
    // Map to the expected format and inject db results
    const formattedSubdomains = subdomainsList.map(sub => {
      const scanResult = updatedLeaderData.find(d => d.domain === sub);
      if (scanResult && scanResult.status === "scan_failed") {
        return {
          name: sub,
          active: true,
          status: "scan_failed",
          error: scanResult.error,
          scan_depth: "shallow",
          last_scanned: scanResult.timestamp
        };
      }
      if (!scanResult) {
        return {
          name: sub,
          active: false,
          status: 'not_scanned',
          error: 'No scan result is available yet.',
          scan_depth: SHALLOW_SCAN_DEPTH,
          last_scanned: null
        };
      }
      return {
        name: sub,
        active: true,
        status: scanResult.status || 'completed',
        score: scanResult.score,
        maturity_level: scanResult.maturity_level || null,
        report: scanResult.report || null,
        scan_depth: scanResult.scan_depth || SHALLOW_SCAN_DEPTH,
        last_scanned: scanResult.timestamp || null
      };
    });

    const variance = buildSubdomainVariance(formattedSubdomains);

    res.json({
      domain: hostname,
      subdomains: formattedSubdomains,
      subdomain_variance: variance
    });
  } catch (err) {
    console.error('[API] /api/subdomains error:', err.message);
    res.status(500).json({ error: 'An internal error occurred during subdomain scanning.' });
  }
});

app.post('/api/scan', scanLimiter, async (req, res) => {
  try {
    const { deep = false } = req.body;
    let port = parseInt(req.body.port, 10) || 443;
    if (port < 1 || port > 65535) port = 443;

    const rawHostname = req.body.hostname;
    if (!rawHostname) return res.status(400).json({ error: 'hostname required' });

    const hostname = sanitizeHostname(rawHostname);
    if (!isValidHostname(hostname) || await isPrivateIP(hostname)) {
      return res.status(400).json({ error: 'Invalid hostname format or forbidden' });
    }
    
    const result = await runDetailedTLSScan(hostname, port, deep);
    
    // Save to local JSON db
    const score = result.quantum_score || 0;
    const maturity = result.status === 'failed' ? 'Failed' : (score >= 90 ? 'Quantum Secure' : score >= 70 ? 'PQC Transitioning' : score >= 50 ? 'Classic Secure' : 'Legacy / Vulnerable');
    saveResult(hostname, {
      domain: hostname,
      score: score,
      maturity_level: maturity,
      timestamp: result.timestamp,
      status: 'completed',
      scan_depth: deep ? 'deep' : SHALLOW_SCAN_DEPTH,
      report: result
    });
    
    const overview = {
      score_breakdown: result.score_breakdown,
      vulnerability_findings: result.vulnerability_findings || [],
      supported_groups: result.supported_groups || [],
      subdomain_variance: result.subdomain_variance || null
    };

    res.json({ ...result, ...overview });
  } catch (err) {
    console.error('[API] /api/scan error:', err.message);
    res.status(500).json({ error: 'An internal error occurred during the TLS scan.' });
  }
});

app.get('/api/leaderboard', (req, res) => {
  res.json(getLeaderboard());
});

app.post('/api/chat', async (req, res) => {
  try {
    const { message, reportContext, history } = req.body;
    
    // Input validation
    if (!message || typeof message !== 'string' || message.length > 2000) {
      return res.status(400).send("Invalid or missing message.");
    }
    
    if (!process.env.GEMINI_API_KEY) {
      // U-07: Return a user-friendly error message
      return res.status(500).send("I'm sorry, the AI advisor is currently unavailable. Please ensure the server is configured with a valid API key and try again.");
    }

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

    // Truncate report context
    let context_json = JSON.stringify(reportContext || {});
    if (context_json.length > 8000) {
        context_json = context_json.substring(0, 8000) + '...(truncated)';
    }
    const context_part = `SCAN REPORT DATA:\n${context_json}\n\n`;

    // Map history to GoogleGenAI format
    let contents = [];
    if (history && Array.isArray(history)) {
      history.forEach(msg => {
        contents.push({
          role: msg.role === 'user' ? 'user' : 'model',
          parts: [{ text: msg.content || '' }]
        });
      });
    }

    // Add current user message with context
    contents.push({
      role: 'user',
      parts: [{ text: context_part + "USER MESSAGE: " + message }]
    });

    res.setHeader('Content-Type', 'text/plain');

    const responseStream = await ai.models.generateContentStream({
      model: 'gemini-1.5-flash',
      contents: contents,
      config: {
        systemInstruction: SYSTEM_PROMPT
      }
    });

    for await (const chunk of responseStream) {
      if (chunk.text) {
        res.write(chunk.text);
      }
    }
    res.end();
  } catch (err) {
    console.error('[API] /api/chat error:', err.message);
    const sanitizedError = "An internal error occurred while communicating with the AI advisor.";
    if (!res.headersSent) {
      res.status(500).send(`\n\n**Error:** ${sanitizedError}`);
    } else {
      res.write(`\n\n**Error:** ${sanitizedError}`);
      res.end();
    }
  }
});

// Serve frontend static files
app.use('/docs', express.static(path.join(__dirname, '../docs')));
app.use(express.static(path.join(__dirname, '../public')));

// Fallback for SPA routing if needed (though it looks like standard HTML pages)
// I-05: Standard Express 5 catch-all syntax
app.get('*all', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

const PORT = 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});
