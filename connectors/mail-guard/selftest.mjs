// Self-test for the mail guard policy with a fake mail server and a fake user answer.
// Run: node selftest.mjs   (exits 1 on any failure)
import assert from 'node:assert/strict';
import { createGuard } from './guard.mjs';

function harness(answer, message = { isDraft: true }) {
  const toAgent = [];
  const childCalls = [];
  const dialogs = [];
  let guard;
  const fakeChild = (msg) => {
    childCalls.push(msg);
    queueMicrotask(() => {
      if (msg.method === 'tools/list')
        guard.fromChild({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              'get-mail-message',
              'send-draft-message',
              'delete-mail-message',
              'send-mail',
              'create-mail-rule',
              'create-calendar-event',
            ].map((name) => ({ name, description: name })),
          },
        });
      else if (msg.params?.name === 'get-chat')
        guard.fromChild({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  topic: '',
                  members: [{ displayName: 'Alex Example' }, { displayName: 'Sam Example' }],
                }),
              },
            ],
          },
        });
      else if (msg.params?.name === 'get-mail-message')
        guard.fromChild({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  subject: 'Quarterly numbers',
                  toRecipients: [{ emailAddress: { address: 'boss@example.com' } }],
                  bodyPreview: 'Hi, attached are the numbers.',
                  ...message,
                }),
              },
            ],
          },
        });
      else guard.fromChild({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok' }] } });
    });
  };
  guard = createGuard({
    label: 'Test (me@example.com)',
    toClient: (msg) => toAgent.push(msg),
    toChild: fakeChild,
    confirm: async (title, lines) => {
      dialogs.push({ title, lines });
      return answer;
    },
  });
  return { guard, toAgent, childCalls, dialogs };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const call = (id, name, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
let passed = 0;
const check = async (title, fn) => {
  await fn();
  passed++;
  console.log('PASS', title);
};

await check('tool list hides dangerous tools and marks confirmed ones', async () => {
  const h = harness(false);
  await h.guard.fromClient({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  await settle();
  const names = h.toAgent[0].result.tools.map((tool) => tool.name);
  assert.deepEqual(names, ['get-mail-message', 'send-draft-message', 'create-calendar-event']);
  assert.match(h.toAgent[0].result.tools[1].description, /must confirm/);
});

await check('a hidden tool is refused and never reaches the mail server', async () => {
  const h = harness(true);
  for (const name of ['delete-mail-message', 'send-mail', 'create-mail-rule', 'remove-account'])
    await h.guard.fromClient(call(2, name));
  await settle();
  assert.equal(h.childCalls.length, 0);
  assert.equal(h.toAgent.length, 4);
  assert.ok(h.toAgent.every((msg) => msg.result.isError && /blocked/.test(msg.result.content[0].text)));
  assert.equal(h.dialogs.length, 0);
});

await check('send shows real recipients/subject and "No" sends nothing', async () => {
  const h = harness(false);
  await h.guard.fromClient(call(3, 'send-draft-message', { messageId: 'm1' }));
  await settle();
  assert.equal(h.dialogs.length, 1);
  assert.ok(h.dialogs[0].lines.some((line) => line.includes('boss@example.com')));
  assert.ok(h.dialogs[0].lines.some((line) => line.includes('Quarterly numbers')));
  assert.ok(!h.childCalls.some((msg) => msg.params?.name === 'send-draft-message'));
  assert.ok(h.toAgent[0].result.isError && /declined/.test(h.toAgent[0].result.content[0].text));
});

await check('"Yes" forwards the send to the mail server', async () => {
  const h = harness(true);
  await h.guard.fromClient(call(4, 'send-draft-message', { messageId: 'm1' }));
  await settle();
  assert.ok(h.childCalls.some((msg) => msg.params?.name === 'send-draft-message' && msg.id === 4));
  assert.equal(h.toAgent[0].id, 4);
  assert.equal(h.toAgent[0].result.isError, undefined);
});

await check('sending a non-draft is refused without asking', async () => {
  const h = harness(true, { isDraft: false });
  await h.guard.fromClient(call(5, 'send-draft-message', { messageId: 'm2' }));
  await settle();
  assert.equal(h.dialogs.length, 0);
  assert.ok(!h.childCalls.some((msg) => msg.params?.name === 'send-draft-message'));
});

await check('calendar changes ask with title and time', async () => {
  const h = harness(false);
  await h.guard.fromClient(
    call(6, 'create-calendar-event', {
      body: {
        subject: 'Board meeting',
        start: { dateTime: '2026-11-01T10:00', timeZone: 'PST' },
        end: { dateTime: '2026-11-01T11:00', timeZone: 'PST' },
      },
    })
  );
  await settle();
  assert.ok(h.dialogs[0].lines.some((line) => line.includes('Board meeting')));
  assert.ok(h.dialogs[0].lines.some((line) => line.includes('2026-11-01T10:00')));
  assert.ok(!h.childCalls.some((msg) => msg.params?.name === 'create-calendar-event'));
});

await check('read and draft tools pass straight through', async () => {
  const h = harness(false);
  await h.guard.fromClient(call(7, 'get-mail-message', { messageId: 'm1' }));
  await h.guard.fromClient(call(8, 'create-reply-draft', { messageId: 'm1' }));
  await settle();
  assert.equal(h.dialogs.length, 0);
  assert.deepEqual(
    h.childCalls.map((msg) => msg.params.name),
    ['get-mail-message', 'create-reply-draft']
  );
});

await check('a Teams message asks with the chat members and text, and "No" sends nothing', async () => {
  const h = harness(false);
  await h.guard.fromClient(
    call(9, 'send-chat-message', { chatId: 'c1', body: { contentType: 'text', content: 'See you at 3' } })
  );
  await settle();
  assert.equal(h.dialogs.length, 1);
  assert.ok(h.dialogs[0].lines.some((line) => line.includes('Alex Example')));
  assert.ok(h.dialogs[0].lines.some((line) => line.includes('See you at 3')));
  assert.ok(!h.childCalls.some((msg) => msg.params?.name === 'send-chat-message'));
  assert.ok(h.toAgent[0].result.isError && /declined/.test(h.toAgent[0].result.content[0].text));
});

await check('"Yes" sends the Teams message; reading chats needs no dialog', async () => {
  const h = harness(true);
  await h.guard.fromClient(call(10, 'list-chats', {}));
  await h.guard.fromClient(call(11, 'list-chat-messages', { chatId: 'c1' }));
  await h.guard.fromClient(call(12, 'send-chat-message', { chatId: 'c1', body: { content: 'ok' } }));
  await settle();
  assert.equal(h.dialogs.length, 1);
  assert.ok(h.childCalls.some((msg) => msg.params?.name === 'send-chat-message' && msg.id === 12));
  assert.ok(h.childCalls.some((msg) => msg.params?.name === 'list-chats'));
});

await check('Teams channel and chat-changing tools stay blocked', async () => {
  const h = harness(true);
  for (const name of ['send-channel-message', 'list-channel-messages', 'create-chat', 'update-chat-message'])
    await h.guard.fromClient(call(13, name));
  await settle();
  assert.equal(h.childCalls.length, 0);
  assert.equal(h.dialogs.length, 0);
});

console.log(`${passed}/10 passed`);
