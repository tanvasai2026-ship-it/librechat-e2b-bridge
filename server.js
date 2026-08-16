/**
 * librechat-e2b-bridge
 *
 * Implements LibreChat's Code Interpreter API contract
 * (https://code.librechat.ai/docs) backed by E2B sandboxes.
 *
 * Endpoints implemented:
 *   POST   /exec
 *   GET    /download/:session_id/:fileId
 *   POST   /upload
 *   GET    /files/:session_id
 *   DELETE /files/:session_id/:fileId
 *
 * Required environment variables:
 *   E2B_API_KEY   - your E2B API key (from e2b.dev)
 *   BRIDGE_API_KEY - a secret you invent; LibreChat must send this back
 *                    as LIBRECHAT_CODE_API_KEY (checked via Authorization
 *                    Bearer header or x-api-key header)
 *   PORT          - provided automatically by Railway
 *   SANDBOX_IDLE_TIMEOUT_MS - optional, defaults to 15 minutes
 */

const express = require('express');
const multer = require('multer');
const { nanoid } = require('nanoid');
const mime = require('mime-types');
const { Sandbox } = require('@e2b/code-interpreter');

const app = express();
app.use(express.json({ limit: '25mb' }));

const upload = multer({ storage: multer.memoryStorage() });

const E2B_API_KEY = process.env.E2B_API_KEY;
const BRIDGE_API_KEY = process.env.BRIDGE_API_KEY;
const SANDBOX_IDLE_TIMEOUT_MS =
  parseInt(process.env.SANDBOX_IDLE_TIMEOUT_MS, 10) || 15 * 60 * 1000;
const WORKDIR = '/home/user';

if (!E2B_API_KEY) {
  console.error('Missing required env var: E2B_API_KEY');
  process.exit(1);
}
if (!BRIDGE_API_KEY) {
  console.error('Missing required env var: BRIDGE_API_KEY');
  process.exit(1);
}
// Add this BEFORE the auth middleware block
app.get('/health', (req, res) => {
  res.json({ status: 'ok', activeSessions: sessions.size });
});

// ---------------------------------------------------------------------------
// Auth middleware — LibreChat sends the configured LIBRECHAT_CODE_API_KEY.
// We accept it either as "Authorization: Bearer <key>" or "x-api-key: <key>".
// ---------------------------------------------------------------------------
app.use((req, res, next) => {
  const authHeader = req.headers['authorization'] || '';
  const bearerKey = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7)
    : null;
  const headerKey = req.headers['x-api-key'];
  const providedKey = bearerKey || headerKey;

  if (providedKey !== BRIDGE_API_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
});

// ---------------------------------------------------------------------------
// Sandbox session management
// Each LibreChat "session_id" maps to one persistent E2B sandbox so that
// variables/files created in one exec call remain available in the next.
// ---------------------------------------------------------------------------
const sessions = new Map(); // session_id -> { sandbox, lastUsed, files: Map(fileId -> {name, path}) }

async function getOrCreateSession(sessionId) {
  const existing = sessions.get(sessionId);
  if (existing) {
    existing.lastUsed = Date.now();
    return existing;
  }

  const sandbox = await Sandbox.create({ apiKey: E2B_API_KEY });
  const session = {
    sandbox,
    lastUsed: Date.now(),
    files: new Map(), // fileId -> { name, path }
  };
  sessions.set(sessionId, session);
  return session;
}

// Periodically close idle sandboxes to avoid runaway E2B usage/cost.
setInterval(async () => {
  const now = Date.now();
  for (const [sessionId, session] of sessions.entries()) {
    if (now - session.lastUsed > SANDBOX_IDLE_TIMEOUT_MS) {
      try {
        await session.sandbox.kill();
      } catch (err) {
        console.error(`Error closing sandbox ${sessionId}:`, err.message);
      }
      sessions.delete(sessionId);
      console.log(`Closed idle sandbox for session ${sessionId}`);
    }
  }
}, 60 * 1000);

// ---------------------------------------------------------------------------
// Language execution strategy
// Python runs through E2B's native Jupyter-style runCode (best file/plot
// support). Other languages are executed via shell commands against a
// temp source file. Compiled languages require the relevant compiler to
// be present in the E2B sandbox template — the default template does not
// include all of c/cpp/d/f90/go/java/rs, so those may fail unless you
// build a custom E2B template with those toolchains installed.
// ---------------------------------------------------------------------------
async function runInSandbox(sandbox, code, lang, args) {
  if (lang === 'py') {
    const execution = await sandbox.runCode(code);
    const stdout = (execution.logs?.stdout || []).join('\n');
    const stderr = (execution.logs?.stderr || []).join('\n');
    return {
      stdout,
      stderr,
      code: execution.error ? 1 : 0,
      signal: null,
      output: stdout,
      message: execution.error ? String(execution.error) : '',
      status: execution.error ? 'error' : 'ok',
    };
  }

  // Generic path for non-Python languages: write source to a file and
  // invoke the matching interpreter/compiler via shell.
  const fileMap = {
    js: { file: 'main.js', cmd: (f) => `node ${f}` },
    ts: { file: 'main.ts', cmd: (f) => `npx -y tsx ${f}` },
    php: { file: 'main.php', cmd: (f) => `php ${f}` },
    r: { file: 'main.r', cmd: (f) => `Rscript ${f}` },
    go: { file: 'main.go', cmd: (f) => `go run ${f}` },
    rs: {
      file: 'main.rs',
      cmd: (f) => `rustc ${f} -o /tmp/out && /tmp/out`,
    },
    c: {
      file: 'main.c',
      cmd: (f) => `gcc ${f} -o /tmp/out && /tmp/out`,
    },
    cpp: {
      file: 'main.cpp',
      cmd: (f) => `g++ ${f} -o /tmp/out && /tmp/out`,
    },
    java: {
      file: 'Main.java',
      cmd: () => `javac Main.java && java Main`,
    },
    f90: {
      file: 'main.f90',
      cmd: (f) => `gfortran ${f} -o /tmp/out && /tmp/out`,
    },
    d: {
      file: 'main.d',
      cmd: (f) => `dmd ${f} -of=/tmp/out && /tmp/out`,
    },
  };

  const entry = fileMap[lang];
  if (!entry) {
    return {
      stdout: '',
      stderr: `Unsupported language: ${lang}`,
      code: 1,
      signal: null,
      output: '',
      message: `Unsupported language: ${lang}`,
      status: 'error',
    };
  }

  const filePath = `${WORKDIR}/${entry.file}`;
  await sandbox.files.write(filePath, code);

  const commandStr = args
    ? `${entry.cmd(entry.file)} ${args}`
    : entry.cmd(entry.file);

  const result = await sandbox.commands.run(commandStr, {
    cwd: WORKDIR,
    timeoutMs: 60_000,
  });

  return {
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    code: result.exitCode || 0,
    signal: null,
    output: result.stdout || '',
    message: result.exitCode ? 'Non-zero exit code' : '',
    status: result.exitCode ? 'error' : 'ok',
  };
}

// List files currently in WORKDIR inside the sandbox (used to detect
// newly created files after a run).
async function listWorkdirFiles(sandbox) {
  try {
    const entries = await sandbox.files.list(WORKDIR);
    return entries
      .filter((e) => e.type === 'file')
      .map((e) => e.name);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// POST /exec
// ---------------------------------------------------------------------------
app.post('/exec', async (req, res) => {
  try {
    const { code, lang, args, session_id, entity_id } = req.body;

    if (!code || !lang) {
      return res.status(400).json({ error: 'code and lang are required' });
    }

    const sessionId = session_id || nanoid();
    const session = await getOrCreateSession(sessionId);

    const before = await listWorkdirFiles(session.sandbox);
    const run = await runInSandbox(session.sandbox, code, lang, args);
    const after = await listWorkdirFiles(session.sandbox);

    const newFileNames = after.filter((name) => !before.includes(name));

    const files = [];
    for (const name of newFileNames) {
      const fileId = nanoid();
      const path = `${WORKDIR}/${name}`;
      session.files.set(fileId, { name, path });
      files.push({ id: fileId, name, path });
    }

    res.json({
      run,
      language: lang,
      version: '1.0.0',
      session_id: sessionId,
      files,
    });
  } catch (err) {
    console.error('Error in /exec:', err);
    res.status(503).json({ error: 'Execution failed', details: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /download/:session_id/:fileId
// ---------------------------------------------------------------------------
app.get('/download/:session_id/:fileId', async (req, res) => {
  try {
    const { session_id, fileId } = req.params;
    const session = sessions.get(session_id);

    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const fileMeta = session.files.get(fileId);
    if (!fileMeta) {
      return res.status(404).json({ error: 'File not found' });
    }

    session.lastUsed = Date.now();

    const content = await session.sandbox.files.read(fileMeta.path, {
      format: 'bytes',
    });

    const contentType =
      mime.lookup(fileMeta.name) || 'application/octet-stream';

    res.setHeader('Content-Type', contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${fileMeta.name}"`
    );
    res.send(Buffer.from(content));
  } catch (err) {
    console.error('Error in /download:', err);
    res.status(404).json({ error: 'File not found', details: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /upload
// ---------------------------------------------------------------------------
app.post('/upload', upload.array('files'), async (req, res) => {
  try {
    const { entity_id, session_id } = req.body;
    const sessionId = session_id || nanoid();
    const session = await getOrCreateSession(sessionId);

    const uploaded = [];
    for (const file of req.files || []) {
      const fileId = nanoid();
      const destPath = `${WORKDIR}/${file.originalname}`;

      await session.sandbox.files.write(destPath, file.buffer);
      session.files.set(fileId, { name: file.originalname, path: destPath });

      uploaded.push({
        name: file.originalname,
        id: fileId,
        session_id: sessionId,
        size: file.size,
        lastModified: new Date().toISOString(),
        etag: '',
        metadata: {
          'content-type': file.mimetype,
          'original-filename': file.originalname,
        },
        contentType: file.mimetype,
      });
    }

    res.json({
      message: 'Files uploaded successfully',
      session_id: sessionId,
      files: uploaded,
    });
  } catch (err) {
    console.error('Error in /upload:', err);
    res.status(413).json({ error: 'Upload failed', details: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /files/:session_id
// ---------------------------------------------------------------------------
app.get('/files/:session_id', async (req, res) => {
  try {
    const { session_id } = req.params;
    const session = sessions.get(session_id);

    if (!session) {
      return res.json([]);
    }

    session.lastUsed = Date.now();

    const result = [];
    for (const [fileId, fileMeta] of session.files.entries()) {
      result.push({
        name: fileMeta.name,
        id: fileId,
        session_id,
        content: '',
        size: 0,
        lastModified: new Date().toISOString(),
        etag: '',
        metadata: {
          'content-type': mime.lookup(fileMeta.name) || 'application/octet-stream',
          'original-filename': fileMeta.name,
        },
        contentType: mime.lookup(fileMeta.name) || 'application/octet-stream',
      });
    }

    res.json(result);
  } catch (err) {
    console.error('Error in /files:', err);
    res.status(500).json({ error: 'Failed to list files', details: err.message });
  }
});

// ---------------------------------------------------------------------------
// DELETE /files/:session_id/:fileId
// ---------------------------------------------------------------------------
app.delete('/files/:session_id/:fileId', async (req, res) => {
  try {
    const { session_id, fileId } = req.params;
    const session = sessions.get(session_id);

    if (!session) {
      return res.status(500).json({ error: 'Session not found' });
    }

    const fileMeta = session.files.get(fileId);
    if (!fileMeta) {
      return res.status(500).json({ error: 'File not found' });
    }

    await session.sandbox.files.remove(fileMeta.path);
    session.files.delete(fileId);

    res.json({ message: 'File deleted' });
  } catch (err) {
    console.error('Error in DELETE /files:', err);
    res.status(500).json({ error: 'Delete failed', details: err.message });
  }
});

// ---------------------------------------------------------------------------
// Health check (for Railway)
// ---------------------------------------------------------------------------
app.get('/health', (req, res) => {
  res.json({ status: 'ok', activeSessions: sessions.size });
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => {
  console.log(`librechat-e2b-bridge listening on port ${PORT}`);
});
