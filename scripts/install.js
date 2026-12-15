// Builds nothing: copies dist/Deck-win32-x64 to %LOCALAPPDATA%\Programs\Deck and points the
// Desktop and Start menu shortcuts at Deck.exe. Run after `npm run pack`.
// If Deck is open, the build is staged in Programs\Deck.next instead (READY written last): Deck shows
// "Update ready · Restart" in its title bar, and that swaps it in without ending any Claude session.
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');

const src = path.join(__dirname, '..', 'dist', 'Deck-win32-x64');
const dest = path.join(process.env.LOCALAPPDATA, 'Programs', 'Deck');
const exe = path.join(dest, 'Deck.exe');

const running = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Deck.exe', '/NH'], { encoding: 'utf8' });
if (running.includes('Deck.exe')) {
  const next = dest + '.next';
  fs.rmSync(next, { recursive: true, force: true });
  fs.cpSync(src, next, { recursive: true });
  fs.writeFileSync(path.join(next, 'READY'), new Date().toISOString());
  console.log(`Deck is open, so the update is staged in ${next}.\nDeck shows "Update ready · Restart" in its title bar within a few seconds; clicking it keeps every session running.`);
  process.exit(0);
}

fs.rmSync(dest + '.next', { recursive: true, force: true });
fs.rmSync(dest, { recursive: true, force: true });
fs.cpSync(src, dest, { recursive: true });

const desktop = execFileSync('powershell.exe', ['-NoProfile', '-Command', "[Environment]::GetFolderPath('Desktop')"], { encoding: 'utf8' }).trim();
const startMenu = path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
const ps = [desktop, startMenu].map(dir => `
$s = (New-Object -ComObject WScript.Shell).CreateShortcut('${path.join(dir, 'Deck.lnk')}')
$s.TargetPath = '${exe}'
$s.Arguments = ''
$s.WorkingDirectory = '${dest}'
$s.IconLocation = '${exe},0'
$s.Description = 'Claude tabs per project'
$s.Save()`).join('\n');
execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'inherit' });
console.log(`Installed ${exe}\nShortcuts: ${path.join(desktop, 'Deck.lnk')}, ${path.join(startMenu, 'Deck.lnk')}`);
