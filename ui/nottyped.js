// Claude Code also submits things you didn't type: background task notices, messages from other Claude
// sessions, slash-command wrappers, the summary after a compaction. None of them is "your last message".
// Shared by main.js (require) and the page (script tag).
const NOT_TYPED = new RegExp('^\\s*(?:' + [
  '<(?:task-notification|system-reminder|command-|local-command|bash-|cross-session-|teammate-message)',
  'Another Claude session sent a message:\\s*<',
  '\\[Cross-session ',
  'This session is being continued from a previous conversation',
].join('|') + ')');
const notTyped = text => NOT_TYPED.test(text);
if (typeof module !== 'undefined') module.exports = { notTyped };
