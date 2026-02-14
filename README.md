# Web Terminal

A simple web-based terminal to run commands on a server (e.g., Render, Railway, etc.) where you don't have direct SSH/terminal access.

## Features
- Execute commands via a web interface.
- Real-time output streaming.
- Supports `cd` to change directories.

## Deployment on Render
1. Create a new Web Service on Render.
2. Connect your repository.
3. Set the **Build Command** to: `npm install`
4. Set the **Start Command** to: `node server.js`
5. Deploy!

## Local Usage
1. Install dependencies:
   ```bash
   npm install
   ```
2. Start the server:
   ```bash
   node server.js
   ```
3. Open `http://localhost:3000` in your browser.

## Security Warning
**WARNING**: This application exposes a shell to anyone who can access the web page. If deployed publicly, **anyone** can run commands on your server.
- Add authentication (e.g., Basic Auth) if deploying to a public URL.
- Use with caution.
