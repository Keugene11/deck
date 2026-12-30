# Deck

**Runs multiple Claude Code sessions in the terminal, in parallel.** A desktop app for running many Claude Code agents at once: every project on the left, its agents as tabs on top.

![Deck with four Claude Code tabs open, one mid-task](screenshot.png)

- Chrome-looking tabs so you can easily switch between sessions, and a preview section on the right to see what you're building
- Each tab has a little icon that shows whether it's still coding or finished

## Features

- **Projects on the left**: every folder in `~/projects`, most recently used first. Type in the search box to filter, or type a new name and press Enter to create the folder (`git init` included). Folders opened from anywhere else with Open Folder stay on the list too.
- **Claude tabs on top**: clicking a project opens a tab running `claude --dangerously-skip-permissions` in that folder. Open as many as you want per project; the sidebar shows how many are open in each one.
- **Built for running several at once**: every Claude tab is started with [parallel.md](parallel.md) appended to its system prompt, so sessions sharing a folder commit only their own files, type-check before pushing, and deploy from a clean checkout instead of shipping each other's half-finished edits.
- **Your last message stays pinned** above each Claude tab's terminal, so a long turn never scrolls it away. Scroll up and it changes to the message that part of the conversation answers. Click it to read the whole thing.
- **Jobs from Chalk**: Chalk, a desktop assistant, can hand Deck a coding job. It opens as a Claude tab behind the one you're on, with the job already sent, and Chalk hears how it went ([jobs.js](jobs.js), `chalkApi` in main.js). Test: `node scripts/test-jobs.js`.
- **PowerShell tabs** sit beside them, for when you want a shell in the same folder.
- **Open files without leaving Deck**: click any file path in terminal output (`src/lib/foo.ts:42` jumps to the line), press Ctrl+P to go to a file by fuzzy name (add `:line` to jump), or browse the file tree under the project list. Files open in their own tabs with line numbers and editing (Ctrl+S saves). A tab you haven't touched follows the disk, so it updates as Claude edits; if you have unsaved changes it warns instead. Images preview too.
- **Live preview beside the terminal** (Ctrl+\): the app you're building runs in a browser pane on the right, so you can test every change without leaving Deck. Each project keeps its own page while you switch tabs. It fills itself in:
  - **Start**: detects the project's dev script (`pnpm dev`, also in `web/`, `app/`, `frontend/`…, or a plain `index.html`) and runs it in a server tab whose logs stay visible. The page opens as soon as the server prints its URL, and keeps retrying while it boots.
  - **Any localhost URL** a server or PowerShell tab prints becomes the page (when none is loaded) or a suggestion in the URL bar.
  - **Claude drives it**: every Claude tab gets `$DECK_PREVIEW` and is told about it ([preview.md](preview.md)). `curl -s -G "$DECK_PREVIEW/preview" --data-urlencode "url=…"` opens the exact page it just changed; `/shot` saves a PNG of what you're seeing so Claude can check its own work; `/console` returns the page's console errors.
  - Back/forward/reload, URL bar, phone width (390px), DevTools (F12), open in your browser, drag the divider to resize. When Claude finishes a turn the reload button gets a dot (hot-reloading dev servers have already updated the page). Logins in the pane persist.
- Real terminals (xterm.js on node-pty), with truecolor, copy/paste, and adjustable font size.

## Shortcuts

| Keys | Action |
| --- | --- |
| Ctrl+Shift+T | New Claude tab in the same project |
| Ctrl+Shift+` | New PowerShell tab in the same project |
| Ctrl+Shift+W | Close tab |
| Ctrl+Shift+L | Redraw a garbled terminal |
| Ctrl+Tab / Ctrl+Shift+Tab | Next / previous tab |
| Ctrl+1…9 | Go to tab |
| Ctrl+Shift+O | Open Folder (Windows picker) |
| Ctrl+Shift+P | Search projects |
| Ctrl+P | Go to file (`name:line` jumps to a line) |
| Ctrl+S | Save the open file tab |
| Ctrl+Shift+B | Show/hide the project list |
| Ctrl+= / Ctrl+- / Ctrl+0 | Font size up / down / reset |
| Ctrl+\ | Show/hide the preview |
| Ctrl+R / F5, F12 (in the preview) | Reload the page, DevTools |

## Run it

Windows only for now. Needs Node and [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (it looks for `~/.local/bin/claude.exe`, then `claude` on your PATH).

```bash
npm install
npm start
```

To install it as an app with Desktop and Start menu shortcuts:

```bash
npm run release   # packs dist/Deck-win32-x64, copies it to %LOCALAPPDATA%\Programs\Deck
```

### Updating while Deck is open

Run `npm run release` with Deck still open (any Claude tab can do it after changing Deck). The build is
staged next to the installed one, Deck shows **Update ready · Restart** in its title bar, and one click
restarts into the new build **with every tab still running**: terminals live in a small background host
(`ptyhost.js`) that outlives Deck, and the new Deck reattaches to them and replays their recent output.
Closing Deck normally still ends its sessions. Test: `node scripts/test-survive.js`.

> Every Claude tab starts with permission prompts skipped. Only open folders you trust.

## Stack

Electron, xterm.js, node-pty (in a separate host process, `ptyhost.js`), plain HTML/CSS/JS (no framework, no bundler).
