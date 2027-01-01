// Self-test for the mail guard policy with a fake mail server and a fake user answer.
// Run: node selftest.mjs   (exits 1 on any failure)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGuard, shareId } from './guard.mjs';
import { attachmentGuid, CHUNK_BYTES, sendChatFile } from './chatSend.mjs';
import { attachFileToDraft, attachmentLine, MAX_ATTACH_BYTES } from './mailAttach.mjs';
import { allowLocation, checkSendFile } from './sendFile.mjs';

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

const LINK = 'https://contoso-my.sharepoint.com/personal/alex/Documents/Microsoft Teams Chat Files/report.pdf';
// Scratch folder inside the repository (or the runtime copy's platform folder), removed at the end.
const SCRATCH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.tmp', 'mail-guard-selftest');
function fileHarness(chatFilesDir) {
  const toAgent = [];
  const childCalls = [];
  let guard;
  const reply = (id, payload, isError) =>
    guard.fromChild({ jsonrpc: '2.0', id, result: { ...(isError ? { isError } : {}), content: [{ type: 'text', text: payload }] } });
  const fakeChild = (msg) => {
    childCalls.push(msg);
    queueMicrotask(() => {
      const name = msg.params?.name;
      if (msg.method === 'tools/list')
        guard.fromChild({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list-chat-messages' }, { name: 'download-bytes-to-file' }] } });
      else if (name === 'get-chat-message')
        reply(
          msg.id,
          JSON.stringify({
            id: msg.params.arguments.chatMessageId,
            attachments: [
              { id: 'f1', contentType: 'reference', name: 'report.pdf', contentUrl: LINK },
              { id: 'f2', contentType: 'reference', name: 'x.pdf', contentUrl: 'https://example.com/x.pdf' },
              { id: 'q1', contentType: 'messageReference' },
            ],
          })
        );
      else if (name === 'download-bytes-to-file') {
        fs.writeFileSync(msg.params.arguments.outputPath, 'PDF');
        reply(msg.id, JSON.stringify({ path: msg.params.arguments.outputPath, bytesWritten: 3 }));
      } else reply(msg.id, 'ok');
    });
  };
  guard = createGuard({ label: 'Test', toClient: (msg) => toAgent.push(msg), toChild: fakeChild, confirm: async () => false, chatFilesDir });
  return { guard, toAgent, childCalls };
}
const fileArgs = (attachmentId) => ({ chatId: '19:abc_def@unq.gbl.spaces', messageId: '1797', attachmentId });

try {
  await check('download-chat-file is listed only when a chat files folder is set', async () => {
    const off = fileHarness('');
    await off.guard.fromClient({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const on = fileHarness(SCRATCH);
    await on.guard.fromClient({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await settle();
    assert.ok(!off.toAgent[0].result.tools.some((tool) => tool.name === 'download-chat-file'));
    assert.ok(on.toAgent[0].result.tools.some((tool) => tool.name === 'download-chat-file'));
    await off.guard.fromClient(call(2, 'download-chat-file', fileArgs('f1')));
    await settle();
    assert.ok(off.toAgent[1].result.isError && /blocked/.test(off.toAgent[1].result.content[0].text));
  });

  await check('a file on the message is saved to disk through the share link', async () => {
    const h = fileHarness(SCRATCH);
    await h.guard.fromClient(call(3, 'download-chat-file', fileArgs('f1')));
    await settle();
    const lookup = h.childCalls.find((msg) => msg.params?.name === 'get-chat-message');
    assert.deepEqual(lookup.params.arguments, { chatId: '19:abc_def@unq.gbl.spaces', chatMessageId: '1797' });
    const download = h.childCalls.find((msg) => msg.params?.name === 'download-bytes-to-file');
    assert.equal(download.params.arguments.target, `/shares/${shareId(LINK)}/driveItem/content`);
    const answer = JSON.parse(h.toAgent[0].result.content[0].text);
    assert.equal(answer.path, path.join(SCRATCH, 'abc_def', '1797-report.pdf'));
    assert.equal(fs.readFileSync(answer.path, 'utf8'), 'PDF');
  });

  await check('a file saved before is returned without downloading again', async () => {
    const h = fileHarness(SCRATCH);
    await h.guard.fromClient(call(4, 'download-chat-file', fileArgs('f1')));
    await settle();
    assert.ok(!h.childCalls.some((msg) => msg.params?.name === 'download-bytes-to-file'));
    assert.equal(JSON.parse(h.toAgent[0].result.content[0].text).alreadySaved, true);
  });

  await check('attachments not on the message, outside SharePoint or not files are refused', async () => {
    const h = fileHarness(SCRATCH);
    for (const [id, attachment] of [[5, 'missing'], [6, 'f2'], [7, 'q1']])
      await h.guard.fromClient(call(id, 'download-chat-file', fileArgs(attachment)));
    await h.guard.fromClient(call(8, 'download-chat-file', { ...fileArgs('f1'), messageId: '../../me' }));
    await h.guard.fromClient(call(9, 'download-chat-file', { ...fileArgs('f1'), target: '/me/drive' }));
    await settle();
    assert.equal(h.toAgent.length, 5);
    assert.ok(h.toAgent.every((msg) => msg.result.isError));
    assert.ok(!h.childCalls.some((msg) => msg.params?.name === 'download-bytes-to-file'));
  });

  await check('download-bytes still cannot read OneDrive files directly', async () => {
    const h = fileHarness(SCRATCH);
    await h.guard.fromClient(call(10, 'download-bytes', { target: `/shares/${shareId(LINK)}/driveItem/content` }));
    await h.guard.fromClient(call(11, 'download-bytes-to-file', { target: '/me/drive/root/content', outputPath: 'C:/x' }));
    await settle();
    assert.equal(h.childCalls.length, 0);
    assert.ok(h.toAgent.every((msg) => msg.result.isError));
  });

  // ---- sending files (send-chat-file, shared with WhatsApp's whatsapp_send_file) ----
  const OUT = path.join(SCRATCH, 'send');
  fs.mkdirSync(path.join(OUT, 'mcp-auth-like', 'data', 'mcp-auth'), { recursive: true });
  const DOC = path.join(OUT, 'Quote 12.docx');
  fs.writeFileSync(DOC, Buffer.alloc(CHUNK_BYTES + 1000, 7));
  fs.writeFileSync(path.join(OUT, '.env'), 'A=1');
  fs.writeFileSync(path.join(OUT, 'server.pem'), 'x');
  fs.writeFileSync(path.join(OUT, 'empty.txt'), '');
  fs.writeFileSync(path.join(OUT, 'mcp-auth-like', 'data', 'mcp-auth', 'creds.json'), '{}');
  const usual = [path.dirname(path.dirname(OUT))];

  await check('files: usual folders, other folders and refused files are told apart', async () => {
    const inside = checkSendFile(DOC, { roots: usual });
    assert.equal(inside.outside, false);
    assert.equal(inside.name, 'Quote 12.docx');
    assert.equal(inside.size, CHUNK_BYTES + 1000);
    assert.equal(checkSendFile(DOC, { roots: ['Z:\\nowhere'] }).outside, true);
    for (const bad of [
      OUT,
      path.join(OUT, 'missing.pdf'),
      'relative\\file.pdf',
      path.join(OUT, '.env'),
      path.join(OUT, 'server.pem'),
      path.join(OUT, 'empty.txt'),
      path.join(OUT, 'mcp-auth-like', 'data', 'mcp-auth', 'creds.json'),
    ])
      assert.ok(checkSendFile(bad, { roots: usual }).error, bad);
    assert.ok(checkSendFile(DOC, { roots: usual, maxBytes: 10 }).error);
  });

  await check('files: only a file outside the usual folders gets the extra "allow location" dialog', async () => {
    const asked = [];
    const confirm = async (title) => (asked.push(title), false);
    assert.equal(await allowLocation(checkSendFile(DOC, { roots: usual }), { service: 'Teams', confirm }), true);
    assert.equal(asked.length, 0);
    assert.equal(await allowLocation(checkSendFile(DOC, { roots: ['Z:\\nowhere'] }), { service: 'Teams', confirm }), false);
    assert.equal(asked.length, 1);
  });

  await check('send-chat-message cannot carry attachments that the dialog would not show', async () => {
    const h = harness(true);
    const body = { body: { contentType: 'html', content: 'hi' }, attachments: [{ id: 'a', contentType: 'reference', contentUrl: LINK }] };
    await h.guard.fromClient(call(30, 'send-chat-message', { chatId: 'c1', body }));
    await settle();
    assert.ok(h.toAgent[0].result.isError && /send-chat-file/.test(h.toAgent[0].result.content[0].text));
    assert.equal(h.dialogs.length, 0);
    assert.ok(!h.childCalls.some((msg) => msg.params?.name === 'send-chat-message'));
  });

  await check('send-chat-file is listed only when the connection enables it', async () => {
    const list = async (chatSendEnabled) => {
      const out = [];
      const g = createGuard({
        label: 'T',
        toClient: (m) => out.push(m),
        toChild: (m) => queueMicrotask(() => g.fromChild({ jsonrpc: '2.0', id: m.id, result: { tools: [] } })),
        chatSendEnabled,
      });
      await g.fromClient({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      await settle();
      return out[0].result.tools.map((t) => t.name);
    };
    assert.ok(!(await list(false)).includes('send-chat-file'));
    assert.ok((await list(true)).includes('send-chat-file'));
  });

  // ---- attaching files to drafts by path (attach-file-to-draft) ----
  /** A fake mailbox with one message; `upload` decides what the connector's upload answers. */
  function mailbox({ isDraft = true, upload = 'ok', existing = [], storedName } = {}) {
    const calls = [];
    const files = [...existing];
    const lookup = async (name, args) => {
      calls.push([name, args]);
      const ok = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
      if (name === 'get-mail-message') return ok({ id: args.messageId, isDraft });
      if (name === 'list-mail-attachments') return ok({ value: [...files] });
      if (name !== 'upload-attachment-from-file') return { isError: true, content: [{ type: 'text', text: 'unexpected ' + name }] };
      if (upload === 'timeout') return null;
      if (upload === 'error') return { isError: true, content: [{ type: 'text', text: '{"error":"HTTP 413"}' }] };
      if (upload === 'ok') files.push({ id: 'new', name: storedName ?? path.basename(args.filePath), size: 9, isInline: false });
      return ok({ name: path.basename(args.filePath) });
    };
    return { calls, lookup, uploads: () => calls.filter((c) => c[0] === 'upload-attachment-from-file') };
  }
  const attach = (box, { file = DOC, roots = usual, confirm = async () => assert.fail('no dialog expected'), ...extra } = {}) =>
    attachFileToDraft({
      args: { messageId: 'AAMk_draft-1=', path: file, ...extra },
      lookup: box.lookup,
      confirm,
      checkFile: (p, options) => checkSendFile(p, { roots, ...options }),
    });

  await check('attach-file-to-draft: a file above 3 MB goes by its path, never as base64', async () => {
    const box = mailbox({ existing: [{ id: 'old', name: 'Quote 12.docx', size: 1 }] });
    const out = await attach(box);
    assert.ok(!out.error, out.error);
    assert.deepEqual(box.uploads(), [
      [
        'upload-attachment-from-file',
        {
          target: '/me/messages/AAMk_draft-1=/attachments',
          filePath: fs.realpathSync.native(DOC),
          contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        },
      ],
    ]);
    const answer = JSON.parse(out.text);
    assert.equal(answer.attachmentId, 'new');
    assert.equal(answer.bytes, CHUNK_BYTES + 1000);
    assert.ok(!(await attach(mailbox({ storedName: 'Quote_12.docx' }))).error, 'a name the mailbox cleaned up');
  });

  await check('attach-file-to-draft: sent mail, secret files and odd arguments never reach the upload', async () => {
    for (const [box, options] of [
      [mailbox({ isDraft: false }), {}],
      [mailbox(), { file: path.join(OUT, '.env') }],
      [mailbox(), { file: path.join(OUT, 'mcp-auth-like', 'data', 'mcp-auth', 'creds.json') }],
      [mailbox(), { file: path.join(OUT, 'missing.pdf') }],
      [mailbox(), { file: 'relative.pdf' }],
      [mailbox(), { messageId: '../users/boss@example.com/messages/1' }],
      [mailbox(), { messageId: '' }],
      [mailbox(), { target: '/me/events/1/attachments' }],
    ]) {
      assert.ok((await attach(box, options)).error);
      assert.equal(box.uploads().length, 0);
    }
    assert.ok(MAX_ATTACH_BYTES === 150 * 1024 * 1024);
  });

  await check('attach-file-to-draft: a file elsewhere is only attached after the user allows it', async () => {
    const no = mailbox();
    assert.match((await attach(no, { roots: ['Z:\\nowhere'], confirm: async () => false })).error, /did not allow/);
    assert.equal(no.uploads().length, 0);
    const yes = mailbox();
    assert.ok(!(await attach(yes, { roots: ['Z:\\nowhere'], confirm: async () => true })).error);
    assert.equal(yes.uploads().length, 1);
  });

  await check('attach-file-to-draft: success is only reported when the file is seen on the draft', async () => {
    assert.match((await attach(mailbox({ upload: 'error' }))).error, /413/);
    assert.match((await attach(mailbox({ upload: 'timeout' }))).error, /did not finish/);
    assert.match((await attach(mailbox({ upload: 'lost' }))).error, /could not be seen/);
  });

  await check('the tool is listed by the guard, the connector’s upload tools stay hidden, the send dialog lists files', async () => {
    const out = [];
    const sent = [];
    const g = createGuard({
      label: 'T',
      draftEditingEnabled: true,
      confirm: async (_title, lines) => (sent.push(lines), false),
      toClient: (m) => out.push(m),
      toChild: (m) =>
        queueMicrotask(() => {
          const name = m.params?.name;
          const reply = (value) => g.fromChild({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } });
          if (m.method === 'tools/list')
            g.fromChild({
              jsonrpc: '2.0',
              id: m.id,
              result: { tools: ['add-mail-attachment', 'upload-attachment-from-file', 'get-upload-url', 'create-mail-attachment-upload-session'].map((n) => ({ name: n })) },
            });
          else if (name === 'get-mail-message') reply({ isDraft: true, subject: 'S' });
          else if (name === 'list-mail-attachments') reply({ value: [{ name: 'count.xlsx', size: 710656 }, { name: 'logo.png', size: 5, isInline: true }] });
          else assert.fail('reached the connector: ' + name);
        }),
    });
    await g.fromClient({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await settle();
    const { tools } = out[0].result;
    assert.deepEqual(tools.map((t) => t.name), ['add-mail-attachment', 'attach-file-to-draft']);
    assert.match(tools[0].description, /attach-file-to-draft/);
    for (const name of ['upload-attachment-from-file', 'get-upload-url', 'create-mail-attachment-upload-session'])
      await g.fromClient(call(2, name, { target: '/me/messages/1/attachments', filePath: DOC }));
    assert.ok(out.slice(1).length === 3 && out.slice(1).every((m) => m.result.isError && /blocked/.test(m.result.content[0].text)));
    await g.fromClient(call(3, 'send-draft-message', { messageId: 'm1' }));
    assert.ok(sent[0].includes('Attachments (1): count.xlsx (694 KB)'));
    assert.equal(attachmentLine([]), 'Attachments: none');
    assert.match(attachmentLine(null), /could not be checked/);
  });

  // A fake Graph behind the guard's lookups, and a fake upload endpoint.
  const GUID = '0a1b2c3d-1111-2222-3333-444455556666';
  function teamsFake({ folderExists = true } = {}) {
    const calls = [];
    const puts = [];
    const lookup = async (name, args) => {
      calls.push([name, args]);
      const ok = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
      switch (name) {
        case 'get-chat':
          return ok({
            topic: 'Lab team',
            members: [
              { displayName: 'Sam Lee', email: 'sam.lee@example.com' },
              { displayName: 'Eric', email: 'eric@example.com' },
              { displayName: 'Eric again', email: 'ERIC@example.com' },
              { displayName: 'Guest without mail' },
            ],
          });
        case 'list-drives':
          return ok({ value: [{ id: 'd1', driveType: 'business', owner: { user: { email: 'sam.lee@example.com' } } }] });
        case 'get-drive-root-item':
          return ok({ id: 'root1' });
        case 'list-folder-files':
          return ok({ value: folderExists ? [{ id: 'f1', name: 'Microsoft Teams Chat Files', folder: {} }] : [{ id: 'x', name: 'Other', folder: {} }] });
        case 'create-onedrive-folder':
          return ok(args.body.folder ? { id: 'fnew', name: args.body.name } : { id: 'item1', name: 'Quote 12 1.docx' });
        case 'create-upload-session':
          return ok({ uploadUrl: 'https://upload.example/session' });
        case 'share-drive-item':
          return ok({ value: [] });
        case 'send-chat-message':
          return ok({ id: 'm77' });
        default:
          return { isError: true, content: [{ type: 'text', text: 'unexpected ' + name }] };
      }
    };
    const put = async (url, init) => {
      puts.push({ url, range: init.headers['Content-Range'], bytes: init.body.length });
      const done = puts.reduce((sum, p) => sum + p.bytes, 0) === CHUNK_BYTES + 1000;
      return {
        ok: true,
        status: done ? 201 : 202,
        json: async () =>
          done ? { id: 'item1', name: 'Quote 12 1.docx', eTag: `"{${GUID.toUpperCase()}},2"`, webUrl: 'https://contoso-my.sharepoint.com/q.docx' } : {},
      };
    };
    return { calls, puts, lookup, put };
  }

  await check('send-chat-file: a declined dialog sends and uploads nothing', async () => {
    const f = teamsFake();
    const dialogs = [];
    const out = await sendChatFile({
      args: { chatId: 'c1', path: DOC },
      label: 'Test',
      lookup: f.lookup,
      put: f.put,
      confirm: async (title, lines) => (dialogs.push({ title, lines }), false),
      checkFile: (p) => checkSendFile(p, { roots: usual }),
    });
    assert.match(out.error, /declined/);
    assert.equal(dialogs.length, 1);
    assert.ok(dialogs[0].lines.some((l) => l.includes('Quote 12.docx')));
    assert.ok(dialogs[0].lines.some((l) => l.includes('Eric')));
    assert.deepEqual(f.calls.map((c) => c[0]), ['get-chat']);
    assert.equal(f.puts.length, 0);
  });

  await check('send-chat-file: uploads in chunks, shares read-only with the members, posts the file', async () => {
    const f = teamsFake();
    const out = await sendChatFile({
      args: { chatId: 'c1', path: DOC, message: 'Quote <draft>' },
      label: 'Test',
      lookup: f.lookup,
      put: f.put,
      confirm: async () => true,
      checkFile: (p) => checkSendFile(p, { roots: usual }),
    });
    assert.ok(!out.error, out.error);
    assert.deepEqual(f.puts.map((p) => p.range), [`bytes 0-${CHUNK_BYTES - 1}/${CHUNK_BYTES + 1000}`, `bytes ${CHUNK_BYTES}-${CHUNK_BYTES + 999}/${CHUNK_BYTES + 1000}`]);
    const create = f.calls.find((c) => c[0] === 'create-onedrive-folder');
    assert.deepEqual(create[1], { driveId: 'd1', driveItemId: 'f1', body: { name: 'Quote 12.docx', file: {}, '@microsoft.graph.conflictBehavior': 'rename' } });
    const share = f.calls.find((c) => c[0] === 'share-drive-item')[1];
    assert.deepEqual(share.body, { recipients: [{ email: 'eric@example.com' }], roles: ['read'], requireSignIn: true, sendInvitation: false });
    const post = f.calls.find((c) => c[0] === 'send-chat-message')[1];
    assert.equal(post.chatId, 'c1');
    assert.equal(post.body.body.content, `<p>Quote &lt;draft&gt;</p><attachment id="${GUID}"></attachment>`);
    assert.deepEqual(post.body.attachments, [{ id: GUID, contentType: 'reference', contentUrl: 'https://contoso-my.sharepoint.com/q.docx', name: 'Quote 12 1.docx' }]);
    assert.equal(JSON.parse(out.text).messageId, 'm77');
  });

  await check('send-chat-file: a file elsewhere needs the extra dialog first; the folder is created when missing', async () => {
    const f = teamsFake({ folderExists: false });
    const titles = [];
    const declined = await sendChatFile({
      args: { chatId: 'c1', path: DOC },
      label: 'Test',
      lookup: f.lookup,
      put: f.put,
      confirm: async (title) => (titles.push(title), false),
      checkFile: (p) => checkSendFile(p, { roots: ['Z:\\nowhere'] }),
    });
    assert.match(declined.error, /did not allow/);
    assert.deepEqual(titles, ['Allow a file from another folder']);
    const ok = await sendChatFile({
      args: { chatId: 'c1', path: DOC },
      label: 'Test',
      lookup: f.lookup,
      put: f.put,
      confirm: async (title) => (titles.push(title), true),
      checkFile: (p) => checkSendFile(p, { roots: ['Z:\\nowhere'] }),
    });
    assert.ok(!ok.error, ok.error);
    assert.deepEqual(titles.slice(1), ['Allow a file from another folder', 'Send file in Teams']);
    const folder = f.calls.find((c) => c[0] === 'create-onedrive-folder' && c[1].body.folder);
    assert.equal(folder[1].body['@microsoft.graph.conflictBehavior'], 'fail');
    assert.equal(attachmentGuid('"{ABC}"'), null);
  });
} finally {
  fs.rmSync(SCRATCH, { recursive: true, force: true });
}

console.log(`${passed}/${passed} passed`);
