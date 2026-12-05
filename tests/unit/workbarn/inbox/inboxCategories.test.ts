import { afterEach, describe, expect, it } from 'vitest';
import { classifyCategory, looksRoutine } from '@/process/services/workbarn/updates/MailInboxService';
import { harness, OWNER } from './fixtures';

describe('mail categories (rules only)', () => {
  it('files advertising as ad', () => {
    expect(classifyCategory(true, 'Zillow <news@zillow.example>', 'Zillow Newsletter: A chill in the air')).toBe('ad');
    expect(classifyCategory(false, 'Rakuten <x@emails.rakuten.example>', 'Go glam with 10% Cash Back')).toBe('ad');
    expect(classifyCategory(false, 'Dealer <a@cars.example>', '[PRICE DROP ALERT] - 2026 Honda Civic')).toBe('ad');
  });

  it('files orders, bills, deliveries, codes, security, calendar and system mail as routine', () => {
    const routine: Array<[string, string]> = [
      ['Shop <orders@shop.example>', 'Your order has shipped'],
      ['Bank <alerts@bank.example>', 'Credit card transaction exceeds alert limit'],
      ['Acme <no-reply@acme.example>', 'Welcome to Acme'],
      ['Jacky <notifications@github.com>', 'Re: [org/repo] fix(agent): keep sources (PR #19)'],
      ['Service <hello@service.example>', 'Your verification code is ready'],
      ['Utility <team@utility.example>', 'Your statement is available'],
      ['Microsoft <account-security-noreply@accountprotection.microsoft.com>', 'New sign-in to your account'],
      ['Carol <carol@partner.example>', 'Accepted: Project sync @ Mon Nov 30'],
      ['Postmaster <postmaster@partner.example>', 'Undeliverable: Quote'],
      ['商店 <service@shop.cn>', '您的订单已发货'],
      ['银行 <service@bank.cn>', '验证码'],
    ];
    for (const [from, subject] of routine)
      expect([subject, classifyCategory(false, from, subject)]).toEqual([subject, 'routine']);
    // Bulk mail the ad check lets through because it is a notice is routine, not main.
    expect(
      classifyCategory(
        true,
        'MyChart <a@providence.example>',
        'A new Wait List Offer has arrived in your MyChart inbox'
      )
    ).toBe('routine');
  });

  it('files what people write as main, also when it is about an invoice or a delivery', () => {
    const main: Array<[string, string]> = [
      ['Alice <alice@friend.example>', 'Lunch tomorrow?'],
      ['Maria Lopez <maria@supplier.example>', 'Re: PO 55821 - delayed shipment'],
      ['Bob <bob@vendor.example>', 'Question about the invoice for October'],
      ['Dana <dana@partner.example>', 'Re: Your order #5512'],
      ['王伟 <wang@partner.cn>', '合同条款想和你确认一下'],
    ];
    for (const [from, subject] of main)
      expect([subject, classifyCategory(false, from, subject)]).toEqual([subject, 'main']);
    // A colleague's mail and a reply stay main even when the mail service marked them as bulk / "Other".
    expect(classifyCategory(true, 'Kevin <k@company.example>', 'New Hire', 'me@company.example')).toBe('main');
    expect(classifyCategory(true, 'Rakuten <x@m.rakuten.example>', 'Re: It’s Something Else [5331]')).toBe('main');
    expect(looksRoutine('Alice <alice@friend.example>', 'Lunch tomorrow?')).toBe(false);
  });
});

describe('categories in the Messages list', () => {
  let h: ReturnType<typeof harness>;
  afterEach(() => h.close());

  it('labels mail rows, leaves chats unlabelled and lets the user’s ad rule win', async () => {
    h = harness({ now: '2026-11-20T12:00:00Z' });
    h.mails.push(
      { id: 'main1', from: 'Alice <alice@partner.example>', subject: 'Contract draft', date: '2026-11-20T10:00:00Z' },
      {
        id: 'rout1',
        from: 'Shop <orders@shop.example>',
        subject: 'Your order has shipped',
        date: '2026-11-20T09:00:00Z',
      },
      {
        id: 'ad1',
        from: 'Zillow <news@zillow.example>',
        subject: 'Zillow Newsletter',
        date: '2026-11-20T08:00:00Z',
        bulk: true,
      }
    );
    h.chats.push({
      id: '15550001@c.us',
      name: 'Dan',
      isGroup: false,
      unread: 0,
      last: { id: 'w1', fromMe: true, sender: 'Me', text: 'ok', at: '2026-11-20T07:00:00Z' },
    });
    const state = await h.inbox.check();
    const category = (id: string): unknown => state.messages.find((row) => row.key.endsWith(':' + id))?.category;
    expect([category('main1'), category('rout1'), category('ad1')]).toEqual(['main', 'routine', 'ad']);
    expect(state.messages.find((row) => row.provider === 'whatsapp')).not.toHaveProperty('category');

    // "This sender is advertising" beats the rules; "not advertising" takes the mail out of the ads again.
    expect(
      h.inbox.setAdRule('gmail-me:main1', true).messages.find((row) => row.key === 'gmail-me:main1')
    ).toMatchObject({
      isAd: true,
      category: 'ad',
    });
    const cleared = h.inbox.setAdRule('gmail-me:ad1', false).messages.find((row) => row.key === 'gmail-me:ad1');
    expect(cleared).toMatchObject({ isAd: false, category: 'main' });
    expect(OWNER).toBe('me@gmail.com');
  });
});
