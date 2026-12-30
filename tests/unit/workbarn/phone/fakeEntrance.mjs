/** Plays Workbarn's local entrance with one scripted agent: it works, asks for permission, then answers. */
import fs from 'node:fs';
import http from 'node:http';

export async function startEntrance(sessionFile, workspace) {
  const chats = new Map();
  const calls = [];
  let made = 0;
  const setups = new Map();
  const inbox = new Map();
  const agents = [
    {
      id: 'a-claude',
      name: 'Claude',
      backend: 'claude',
      models: [{ id: 'opus', name: 'Opus', efforts: ['low', 'high'] }],
    },
    {
      id: 'a-gemini',
      name: 'Gemini',
      backend: 'antigravity',
      models: [{ id: 'neon', name: 'Neon', efforts: ['low', 'medium'], effort: 'medium' }],
    },
  ];
  const plain = { agent: 'a-claude', model: 'opus', effort: 'high', search: false, by: 'Claude · Opus', reason: '' };
  const noteSetup = (id, { agent, model, effort, search }) => {
    const old = setups.get(id) ?? plain;
    setups.set(id, { ...old, ...(agent ? { agent, model, effort } : {}), ...(search === undefined ? {} : { search }) });
  };
  const chat = (id, title, messages = []) => {
    const row = { id, title, project: 'Demo', workspace, state: 'idle', updatedAt: 1_700_000_000_000, messages };
    Object.assign(row, {
      agent: 'Claude Code',
      older: '',
      approvals: [],
      ask: [],
      activity: '',
      background: 0,
      canSend: true,
    });
    chats.set(id, row);
    return row;
  };
  const say = (row, role, text, id = `m${row.messages.length + 1}`) => {
    row.messages = [...row.messages.filter((message) => message.id !== id), { id, role, text, createdAt: 1 }];
  };
  const work = (row, text) => {
    say(row, 'user', text);
    row.state = 'running';
    row.activity = 'Bash';
    setTimeout(() => {
      say(row, 'assistant', 'Working', 'reply');
      row.state = 'approval';
      const options = [
        { value: 'proceed_once', label: 'Allow' },
        { value: 'proceed_always', label: 'Always allow' },
        { value: 'cancel', label: 'Deny' },
      ];
      row.approvals = [{ id: 'call-1', title: 'Run a command', detail: 'echo hello', options }];
    }, 60);
  };
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const value = body ? JSON.parse(body) : {};
    const url = new URL(request.url, 'http://x');
    const [, , id, action] = url.pathname.split('/');
    const answer = (status, data) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(data));
    };
    if (request.headers.authorization !== 'Bearer s3cret') return answer(401, { error: 'unauthorized' });
    if (request.method === 'POST') calls.push({ route: url.pathname, body: value });
    if (request.method === 'GET' && url.pathname === '/agents') return answer(200, agents);
    if (request.method === 'GET' && url.pathname.startsWith('/inbox/'))
      return inbox.has(id) ? answer(200, inbox.get(id)) : answer(404, { error: 'notFound' });
    if (request.method === 'GET' && action === 'setup') return answer(200, setups.get(id) ?? plain);
    if (request.method === 'GET')
      return id
        ? chats.has(id)
          ? answer(200, chats.get(id))
          : answer(404, { error: 'notFound' })
        : answer(
            200,
            [...chats.values()].map(({ messages: _messages, ...row }) => row)
          );
    if (!id) {
      const row = chat(`made-${++made}`, value.text);
      noteSetup(row.id, value);
      if (value.message) inbox.get(value.message).conversation = row.id;
      work(row, value.text);
      return answer(200, { id: row.id });
    }
    const row = chats.get(id);
    if (!row) return answer(404, { error: 'notFound' });
    if (action === 'messages') {
      if (row.state !== 'idle') return answer(409, { error: 'busy' });
      noteSetup(id, value);
      work(row, value.text);
    } else if (action === 'approve') {
      row.approvals = [];
      row.state = 'running';
      setTimeout(() => {
        say(row, 'assistant', `Working, done: ${value.value}`, 'reply');
        row.state = 'idle';
        row.activity = '';
      }, 60);
    } else if (action === 'stop') Object.assign(row, { state: 'idle', approvals: [], activity: '', background: 0 });
    answer(200, {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(
    sessionFile,
    JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, secret: 's3cret', images: true })
  );
  return {
    chat,
    inbox,
    chats,
    say,
    calls,
    setups,
    plain,
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))),
  };
}
