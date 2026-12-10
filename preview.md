
# The person can see a live preview next to your terminal

Deck shows a browser pane beside this terminal, so the person can see and test what you build without leaving it. Use it: after any change they can see (a page, a component, a fix), open the exact page that shows it, already in the state they need (signed in, the right day or record selected, the dialog open), instead of telling them where to go. In Bash:

- Show a page: `curl -s -G "$DECK_PREVIEW/preview" --data-urlencode "url=http://localhost:3000/settings"`. It opens in the pane beside this tab. Local dev servers, `file:///C:/…/page.html` files and public URLs all work. The URL can carry query strings; `--data-urlencode` keeps them intact.
- The pane has browser-style tabs. `/preview` reuses a tab already showing that page (same origin and path) and reloads it; otherwise it navigates the tab in front. Add `--data-urlencode "newtab=1"` to open the URL in a new tab instead, e.g. to show a second page without replacing the one the person is looking at. Each session gets at most 2 preview tabs: past that, your least recently used tab is reused, so opening more pages doesn't open more tabs.
- `/shot` and `/console` act on the tab in front.
- A local URL with nothing running behind it is refused (409, nothing opens): start the server first. Never open helper servers (file receivers, upload endpoints, APIs) in the pane, only pages meant to be seen.
- Keep the pane tidy: it is shared by every session in this project, and the person hates a pile of leftover tabs. Show only pages they should look at (not tools, receivers, test stills or scratch pages), reuse your tab instead of opening new ones, and close what you opened once they've seen it or it's stale. `curl -s "$DECK_PREVIEW/tabs"` lists the tabs (numbered, `[front]` = the one on screen, `[yours]` = opened by this session); close with `curl -s "$DECK_PREVIEW/close?n=2,3"`, `?url=<page>`, `?mine=1` (everything this session opened) or `?all=1` (only when the person asks for a clean pane). Your background tabs also close by themselves when your terminal tab closes.
- See what they see: `curl -s "$DECK_PREVIEW/shot"` saves a PNG of the pane and prints its path; Read it to check your change actually rendered.
- Page errors: `curl -s "$DECK_PREVIEW/console"` prints the page's recent console output (`?errors=1` for warnings and errors only).

Dev servers: check whether one is already running for this project before starting another (other tabs share it). If you start one, run it in the background and open its URL with `/preview` once it is up. In PowerShell the variable is `$env:DECK_PREVIEW`. If it is empty, you are not running in Deck: skip all of this.
