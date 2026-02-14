const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

// ─── HTTP Server ─────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    if (req.url === '/' || req.url === '/index.html') {
        fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
            if (err) {
                res.writeHead(500);
                res.end('Error loading page');
            } else {
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end(data);
            }
        });
    } else if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            status: 'ok',
            uptime: process.uptime(),
            connections: wss.clients.size,
            platform: process.platform,
            node: process.version,
        }));
    } else {
        res.writeHead(404);
        res.end('Not found');
    }
});

// ─── WebSocket Server ────────────────────────────────────────────────
const wss = new WebSocket.Server({ server });

// Heartbeat: detect dead connections
const HEARTBEAT_INTERVAL = 30000;

function heartbeat() {
    this.isAlive = true;
}

const heartbeatTimer = setInterval(() => {
    wss.clients.forEach((ws) => {
        if (ws.isAlive === false) {
            console.log('[heartbeat] Terminating dead connection');
            return ws.terminate();
        }
        ws.isAlive = false;
        ws.ping();
    });
}, HEARTBEAT_INTERVAL);

wss.on('close', () => clearInterval(heartbeatTimer));

// Determine the default shell
function getDefaultShell() {
    if (process.platform === 'win32') return 'cmd.exe';
    const shells = ['/bin/bash', '/bin/sh', '/bin/ash'];
    for (const sh of shells) {
        try {
            fs.accessSync(sh, fs.constants.X_OK);
            return sh;
        } catch (e) { }
    }
    return process.env.SHELL || '/bin/sh';
}

wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', heartbeat);

    const shell = getDefaultShell();
    const homeDir = process.env.HOME || process.env.USERPROFILE || process.cwd();

    // -l = login (sources ~/.profile, ~/.bash_profile, etc.)
    // -i = interactive (shows prompt, enables readline)
    // The -i flag causes a harmless "no job control" warning without a PTY;
    // we filter that from stderr below.
    const shellArgs = [];
    if (shell.endsWith('bash') || shell.endsWith('sh') || shell.endsWith('ash')) {
        shellArgs.push('-li');
    }

    const shellProcess = spawn(shell, shellArgs, {
        cwd: homeDir,
        env: {
            ...process.env,
            TERM: 'xterm-256color',
            COLORTERM: 'truecolor',
            FORCE_COLOR: '1',
            // Force ls and other tools to output colors even without a real TTY
            CLICOLOR_FORCE: '1',
            PS1: '\\[\\033[1;32m\\]\\u@\\h\\[\\033[0m\\]:\\[\\033[1;34m\\]\\w\\[\\033[0m\\]$ ',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        // Create a process group so Ctrl+C can signal ALL child processes
        detached: true,
    });

    const pgid = -shellProcess.pid; // negative PID = entire process group

    console.log(`[shell] New session: PID ${shellProcess.pid}, shell: ${shell}`);

    // ── Helper: safely send data to the WebSocket ────────────────────
    function wsSend(data) {
        try {
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(data);
            }
        } catch (e) {
            console.error('[ws] Send error:', e.message);
        }
    }

    // ── stdout → WebSocket ───────────────────────────────────────────
    // Command output from bash. Convert bare \n to \r\n for xterm.js.
    shellProcess.stdout.on('data', (data) => {
        const output = data.toString().replace(/\r?\n/g, '\r\n');
        wsSend(output);
    });

    // ── stderr → WebSocket ───────────────────────────────────────────
    // Prompt, errors, and warnings from bash.
    // Filter the harmless "no job control" warning that bash -i emits
    // when not connected to a real TTY.
    shellProcess.stderr.on('data', (data) => {
        let text = data.toString();
        // Suppress bash job control warnings
        text = text.replace(/.*(?:initialize_job_control|no job control).*\n?/gi, '');
        if (!text) return; // nothing left after filtering
        const output = text.replace(/\r?\n/g, '\r\n');
        wsSend(output);
    });

    shellProcess.on('exit', (code, signal) => {
        console.log(`[shell] Process exited: code=${code}, signal=${signal}`);
        wsSend(`\r\n\x1b[31m[Shell exited: code=${code}, signal=${signal}]\x1b[0m\r\n`);
        try { ws.close(); } catch (e) { }
    });

    shellProcess.on('error', (err) => {
        console.error('[shell] Spawn error:', err.message);
        wsSend(`\r\n\x1b[31m[Error: ${err.message}]\x1b[0m\r\n`);
        try { ws.close(); } catch (e) { }
    });

    // ── WebSocket → Shell stdin ─────────────────────────────────────────
    //
    // Bash -i with readline echoes typed characters via stderr automatically.
    // We do NOT manually echo printable input — that would cause double text.
    // We only echo signal indicators (^C, ^Z, etc.) and handle control chars.
    //
    ws.on('message', (msg) => {
        const input = msg.toString();

        // Handle resize events (JSON messages from the client)
        try {
            const parsed = JSON.parse(input);
            if (parsed.type === 'resize' && parsed.cols && parsed.rows) {
                return; // no PTY resize support with child_process
            }
        } catch (e) {
            // Not JSON — raw terminal input, fall through
        }

        if (shellProcess.killed) return;

        try {
            // ─── Signal control characters ───────────────────────────
            if (input === '\x03') {
                // Ctrl+C → SIGINT to entire process group
                try { process.kill(pgid, 'SIGINT'); } catch (e) {
                    try { shellProcess.kill('SIGINT'); } catch (e2) { }
                }
                wsSend('^C\r\n');
                return;
            }
            if (input === '\x04') {
                // Ctrl+D → EOF (close stdin)
                try { shellProcess.stdin.end(); } catch (e) { }
                return;
            }
            if (input === '\x1a') {
                // Ctrl+Z → SIGTSTP
                try { process.kill(pgid, 'SIGTSTP'); } catch (e) { }
                wsSend('^Z\r\n');
                return;
            }
            if (input === '\x1c') {
                // Ctrl+\ → SIGQUIT
                try { process.kill(pgid, 'SIGQUIT'); } catch (e) { }
                wsSend('^\\\r\n');
                return;
            }

            // ─── Ctrl+L (clear screen) ──────────────────────────────
            if (input === '\x0c') {
                wsSend('\x1b[2J\x1b[H'); // ANSI: clear screen + cursor home
                if (shellProcess.stdin.writable) shellProcess.stdin.write('\n');
                return;
            }

            if (!shellProcess.stdin.writable) return;

            // ─── All other input → forward to bash stdin ─────────────
            // Bash's readline handles echo, so we just pass input through.
            // Convert \r (from xterm.js Enter key) to \n (what bash expects).
            shellProcess.stdin.write(input.replace(/\r/g, '\n'));

        } catch (e) {
            console.error('[ws→shell] Error:', e.message);
        }
    });

    // ── Cleanup when WebSocket closes ────────────────────────────────
    ws.on('close', () => {
        console.log(`[shell] Connection closed, killing PID ${shellProcess.pid}`);
        try {
            process.kill(pgid, 'SIGTERM');
            setTimeout(() => {
                try { process.kill(pgid, 'SIGKILL'); } catch (e) { }
            }, 2000);
        } catch (e) {
            try { shellProcess.kill('SIGKILL'); } catch (e2) { }
        }
    });

    ws.on('error', (err) => {
        console.error('[ws] Error:', err.message);
        try { process.kill(pgid, 'SIGTERM'); } catch (e) {
            try { shellProcess.kill('SIGTERM'); } catch (e2) { }
        }
    });
});

// ─── Start ───────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    const boxWidth = 42;
    const shell = getDefaultShell();
    const platform = process.platform;

    // Strip ANSI codes to get visible length
    const stripAnsi = (str) => str.replace(/\x1b\[[0-9;]*m/g, '');

    // Pad a line to the correct width (accounting for ANSI invisible chars)
    const padLine = (text) => {
        const visibleLen = stripAnsi(text).length;
        // boxWidth - 3 (for "║  ") - 2 (for " ║") = boxWidth - 5
        const padding = ' '.repeat(Math.max(0, boxWidth - 5 - visibleLen));
        return text + padding;
    };

    console.log(`\x1b[36m╔${'═'.repeat(boxWidth - 2)}╗\x1b[0m`);
    console.log(`\x1b[36m║\x1b[0m  ${padLine(`Web Terminal running on port \x1b[33m${PORT}\x1b[0m`)} \x1b[36m║\x1b[0m`);
    console.log(`\x1b[36m║\x1b[0m  ${padLine(`http://localhost:${PORT}`)} \x1b[36m║\x1b[0m`);
    console.log(`\x1b[36m║\x1b[0m  ${padLine(`Shell: ${shell}`)} \x1b[36m║\x1b[0m`);
    console.log(`\x1b[36m║\x1b[0m  ${padLine(`Platform: ${platform}`)} \x1b[36m║\x1b[0m`);
    console.log(`\x1b[36m║\x1b[0m  ${padLine('Mode: pipe + readline echo')} \x1b[36m║\x1b[0m`);
    console.log(`\x1b[36m╚${'═'.repeat(boxWidth - 2)}╝\x1b[0m`);
});

// Graceful shutdown
process.on('SIGTERM', () => {
    console.log('[server] SIGTERM received, shutting down...');
    wss.clients.forEach((ws) => ws.close());
    server.close();
    process.exit(0);
});

process.on('SIGINT', () => {
    console.log('[server] SIGINT received, shutting down...');
    wss.clients.forEach((ws) => ws.close());
    server.close();
    process.exit(0);
});
