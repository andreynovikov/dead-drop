# Dead Drop

Anonymous, password-protected file exchange. Files are encrypted in the browser before upload, and the server
stores only ciphertext. Upload keys issued by the operator control who can upload; anyone who knows a drop's
password can download from it.

> Status: under construction. See `implementation_plan.md` for the design and milestone progress.

## Quick start (development)

```sh
nvm use          # Node 24
npm install
npm run dev      # http://127.0.0.1:8080
npm run check    # typecheck + lint + unit/integration tests
npm run test:e2e # Playwright: desktop + mobile, Chromium/Firefox/WebKit
```

Deployment (Docker + nginx) and operations (upload keys, backups) are documented in milestone M8.
Contributor conventions: see `AGENTS.md`.
