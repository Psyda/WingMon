#!/usr/bin/env node
// Claude Code hook: mirrors what each Claude session is doing into
// data/claude/<session>.json so the tiny display can show it live.
// Reads the hook payload on stdin. Never prints anything and always exits 0,
// so it can never block or alter a Claude session.
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'data', 'claude');

const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const base = (p) => (p ? path.basename(String(p)) : '');

function describeTool(name, input = {}) {
  if (name === 'Bash' || name === 'PowerShell') return clip(input.description || input.command, 90);
  if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') return `Editing ${base(input.file_path || input.notebook_path)}`;
  if (name === 'Read') return `Reading ${base(input.file_path)}`;
  if (name === 'Grep' || name === 'Glob') return `Searching for ${clip(input.pattern, 60)}`;
  if (name === 'Agent' || name === 'Task') return `Agent: ${clip(input.description, 70)}`;
  if (name === 'WebSearch') return `Web search: ${clip(input.query, 60)}`;
  if (name === 'WebFetch') return 'Reading a web page';
  if (name === 'Skill') return `Loading skill ${clip(input.skill, 40)}`;
  if (name === 'AskUserQuestion') return 'Asking you a question';
  if (/update_plan$|^TodoWrite$|^Task(Create|Update)$/.test(name)) return 'Updating the plan';
  if (/wrap_up$/.test(name)) return 'Wrapping up';
  if (name.startsWith('mcp__')) {
    const parts = name.split('__');
    return clip(`${parts[parts.length - 1].replace(/_/g, ' ')} (${parts[1].replace(/_/g, ' ')})`, 70);
  }
  return name;
}

const step = (t) => ({ content: clip(t.content || t.subject || t.activeForm, 80), status: t.status || 'pending' });

// Keep the session's step list in sync with whichever planning tool is in use.
function trackPlan(s, name, input = {}) {
  if (name === 'TodoWrite' && Array.isArray(input.todos)) {
    s.steps = input.todos.map(step);
  } else if (/update_plan$/.test(name)) {
    if (Array.isArray(input.items)) s.steps = input.items.map(step);
    for (const n of input.done || []) if (s.steps[n - 1]) s.steps[n - 1].status = 'completed';
    if (input.advance) {
      const cur = s.steps.find((x) => x.status === 'in_progress');
      if (cur) cur.status = 'completed';
      const next = s.steps.find((x) => x.status === 'pending');
      if (next) next.status = 'in_progress';
    }
    if (input.start && s.steps[input.start - 1]) {
      for (const x of s.steps) if (x.status === 'in_progress') x.status = 'completed';
      s.steps[input.start - 1].status = 'in_progress';
    }
  } else if (/wrap_up$/.test(name)) {
    for (const x of s.steps) x.status = 'completed';
  } else if (name === 'TaskCreate') {
    s.steps.push(step(input));
  } else if (name === 'TaskUpdate') {
    const target = s.steps[Number(input.taskId) - 1];
    if (target && input.status === 'deleted') s.steps.splice(s.steps.indexOf(target), 1);
    else if (target && input.status) target.status = input.status;
  }
}

function run(input) {
  const id = String(input.session_id || '').replace(/[^\w-]/g, '');
  if (!id) return;
  const file = path.join(DIR, `${id}.json`);
  const event = input.hook_event_name;

  if (event === 'SessionEnd') {
    fs.rmSync(file, { force: true });
    return;
  }

  let s;
  try {
    s = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    s = { id, state: 'idle', task: '', detail: '', steps: [], started: new Date().toISOString() };
  }
  if (input.cwd) {
    s.cwd = input.cwd;
    s.project = base(input.cwd);
  }
  if (!Array.isArray(s.steps)) s.steps = [];

  if (event === 'UserPromptSubmit') {
    s.state = 'working';
    // Background-task notices and other system messages arrive as prompts
    // wrapped in <tags>; they are not the user's task, so keep the old one.
    const prompt = String(input.prompt || '').trim();
    if (prompt && !prompt.startsWith('<')) s.task = clip(prompt, 160);
    s.detail = 'Thinking';
    if (s.steps.length && s.steps.every((x) => x.status === 'completed')) s.steps = [];
  } else if (event === 'PreToolUse') {
    s.state = 'working';
    s.detail = describeTool(input.tool_name || '', input.tool_input);
    trackPlan(s, input.tool_name || '', input.tool_input);
  } else if (event === 'PostToolUse') {
    s.state = 'working';
  } else if (event === 'PermissionRequest') {
    s.state = 'waiting';
    s.detail = `Needs permission: ${describeTool(input.tool_name || '', input.tool_input)}`;
  } else if (event === 'Notification') {
    if (s.state === 'done') return; // idle reminders after a finished turn are not news
    s.state = 'waiting';
    s.detail = clip(input.message, 110) || 'Waiting for you';
  } else if (event === 'Stop') {
    s.state = 'done';
    s.detail = 'Finished';
  } else if (event !== 'SessionStart') {
    return;
  }

  s.updated = new Date().toISOString();
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, file);
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  try {
    run(JSON.parse(raw));
  } catch {
    /* never surface errors to Claude */
  }
  process.exit(0);
});
