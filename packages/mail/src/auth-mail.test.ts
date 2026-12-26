import { describe, expect, it } from 'vitest';
import {
  EmailLintError,
  lintEmail,
  renderLockNotice,
  renderPasswordReset,
  renderSignupLink,
} from './templates.ts';

const APP = 'https://app.omnibridge.co.uk';

describe('sign-in emails (USR-5, USR-7, TEN-8, MAIL-2)', () => {
  it('[USR-5] the lock notice tells the user, and an admin who it is about', () => {
    const own = renderLockNotice({ recipientName: 'Sam Admin', lockedUntil: '21/10/2026 10:15' });
    expect(own.subject).toBe('Sign in to your OmniBridge account is locked');
    expect(own.text).toContain('paused until 21/10/2026 10:15 (UK time)');
    const admin = renderLockNotice({
      recipientName: 'Pat Owner',
      lockedName: 'Sam <Admin>',
      lockedUntil: '21/10/2026 10:15',
    });
    expect(admin.subject).toBe('Sign in locked for Sam <Admin> on OmniBridge');
    expect(admin.html).toContain('Sam &lt;Admin&gt;');
    expect(admin.html).not.toContain('<Admin>');
    lintEmail(own);
    lintEmail(admin);
  });

  it('[USR-7] the reset email links to the app origin only and says MFA is still needed', () => {
    const mail = renderPasswordReset({
      recipientName: 'Sam Admin',
      resetUrl: `${APP}/reset-password?token=abc`,
      appOrigin: APP,
      expiresAt: '21/10/2026 10:30',
    });
    expect(mail.text).toContain(`${APP}/reset-password?token=abc`);
    expect(mail.text).toContain('authenticator app');
    for (const resetUrl of ['https://evil.example/reset', 'http://app.omnibridge.co.uk/reset']) {
      expect(() =>
        renderPasswordReset({ recipientName: 'x', resetUrl, appOrigin: APP, expiresAt: 'x' }),
      ).toThrow(EmailLintError);
    }
  });

  it('[TEN-8] the sign-up email has the link, how long it works, and says nothing about an account', () => {
    const values = { link: `${APP}/signup/abc123`, appOrigin: APP, validForMs: 24 * 3_600_000 };
    const mail = renderSignupLink(values);
    expect(mail.subject).toBe('Set up your OmniBridge workspace');
    expect(mail.html).toContain(`href="${APP}/signup/abc123"`);
    expect(mail.html).toContain('Set up your workspace</a>');
    expect(mail.text).toContain(`Set up your workspace: ${APP}/signup/abc123`);
    for (const body of [mail.text, mail.html]) {
      expect(body).toContain('Someone asked to set up a workspace on OmniBridge with this email');
      expect(body).toContain('for 24 hours');
      expect(body).toContain('If it was not you, you can ignore this email.');
    }
    // Whether the email has an account is told to the holder of the link only.
    expect(`${mail.subject} ${mail.text} ${mail.html}`).not.toMatch(/account|password|sign in/i);
    lintEmail(mail);
    for (const link of [
      'https://evil.example/signup/abc123',
      'http://app.omnibridge.co.uk/signup/abc123',
      'not a link',
    ]) {
      expect(() => renderSignupLink({ ...values, link }), link).toThrow(EmailLintError);
    }
  });
});
