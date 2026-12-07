import { expect, test } from '@playwright/test';
import {
  announcementEntries, emitFinal, launch, mockRequests, openFixture, openPanel, resetMock, sendIntent,
  setPermission, voiceState,
} from './helpers.js';

function stubExtensionVoice() {
  if (location.protocol !== 'chrome-extension:') return;
  const voice = { spoken: [], pending: null, hold: null, fail: null, stops: 0 };
  voice.finish = (type = 'end') => {
    const notify = voice.pending;
    voice.pending = null;
    notify?.({ type });
  };
  window.demoVoice = voice;
  Object.defineProperty(chrome, 'tts', {
    value: {
      getVoices: async () => [{ voiceName: 'Demo voice', lang: 'en-US', remote: false, eventTypes: ['end'] }],
      speak: async (text, { onEvent }) => {
        voice.spoken.push(text);
        voice.pending = onEvent;
        if (text.startsWith(voice.fail ?? '\0')) voice.finish('error');
        else if (!text.startsWith(voice.hold ?? '\0')) voice.finish();
      },
      stop: () => {
        voice.stops += 1;
        voice.finish('interrupted');
      },
      isSpeaking: async () => {
        await voice.stopAck;
        return Boolean(voice.pending);
      },
    },
  });
}

async function showDemoOptions(panel) {
  await panel.locator('#settings-toggle').click();
  await panel.locator('#demo-options summary').click();
}

function extensionAnnouncements(panel) {
  return panel.evaluate(() => window.demoVoice.spoken);
}

test('typed commands work without a microphone, honor consent, and persist with extension voice', async () => {
  const voice = { permission: 'denied', gum: 'deny' };
  let browser = await launch({ voice });
  try {
    await browser.context.addInitScript(stubExtensionVoice);
    await resetMock();
    await openFixture(browser.context, '/article');
    const panel = await openPanel(browser.context, browser.extensionId);
    await expect(panel.locator('body')).toHaveAttribute('data-ready', 'true');
    const command = panel.getByRole('textbox', { name: 'Command' });
    await expect(command).toBeHidden();
    expect(await extensionAnnouncements(panel)).toEqual([]);

    await showDemoOptions(panel);
    const typed = panel.getByRole('checkbox', { name: 'Enable typed commands' });
    const tts = panel.getByRole('checkbox', { name: 'Use extension voice' });
    await expect(typed).not.toBeChecked();
    await expect(tts).not.toBeChecked();
    await typed.check();
    await panel.locator('#settings-toggle').click();
    await expect(command).toBeVisible();
    await expect(panel.locator('#listen')).toBeVisible();
    await command.fill('   ');
    await command.press('Enter');
    expect(await mockRequests()).toHaveLength(0);

    const instruction = 'What is this page about? Read the second paragraph.';
    await command.fill(instruction);
    await panel.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(command).toBeFocused();
    await expect(command).toHaveValue('');
    await expect(panel.locator('#ask-question')).toContainText('page text');
    expect(JSON.stringify(await mockRequests())).not.toContain('Bring water');
    await command.fill('1');
    await command.press('Enter');
    await expect(panel.locator('#transcript')).toContainText('Bring water.');
    expect(await announcementEntries(panel)).not.toContain(`I heard: ${instruction}`);
    expect(await voiceState(panel)).toMatchObject({ gumCalls: 0, starts: 0, installCalls: [] });

    await panel.locator('#settings-toggle').click();
    await tts.check();
    await expect.poll(() => extensionAnnouncements(panel)).toContain('Extension voice enabled.');
    const previousLive = await announcementEntries(panel);
    await panel.locator('#settings-toggle').click();
    await panel.setViewportSize({ width: 320, height: 680 });
    await command.fill('help');
    await command.press('Enter');
    await expect.poll(async () => (await extensionAnnouncements(panel)).join(' '))
      .toContain('You can ask what this page is about');
    expect(await announcementEntries(panel)).toEqual(previousLive);
    expect(await panel.evaluate(() => document.documentElement.scrollWidth)).toBe(320);

    const profileDir = browser.dir;
    await browser.context.close();
    browser = await launch({ profileDir, voice });
    await browser.context.addInitScript(stubExtensionVoice);
    const reopened = await openPanel(browser.context, browser.extensionId, { seed: false });
    await expect(reopened.getByRole('textbox', { name: 'Command' })).toBeVisible();
    await showDemoOptions(reopened);
    await expect(reopened.getByRole('checkbox', { name: 'Enable typed commands' })).toBeChecked();
    await expect(reopened.getByRole('checkbox', { name: 'Use extension voice' })).toBeChecked();
    await reopened.getByRole('textbox', { name: 'Command' }).fill('Unsent draft');
    await reopened.getByRole('checkbox', { name: 'Enable typed commands' }).uncheck();
    await expect(reopened.locator('#typed-command')).toBeHidden();
    await expect(reopened.locator('#command-text')).toHaveValue('');
    await expect(reopened.getByRole('checkbox', { name: 'Use extension voice' })).toBeChecked();
  } finally {
    await browser.context.close();
  }
});

test('extension voice completes the prompt before the microphone and can be stopped or switched off', async () => {
  const { context, extensionId } = await launch();
  try {
    await context.addInitScript(stubExtensionVoice);
    await resetMock();
    await openFixture(context, '/article');
    const panel = await openPanel(context, extensionId);
    await showDemoOptions(panel);
    const tts = panel.getByRole('checkbox', { name: 'Use extension voice' });
    await tts.check();
    await expect.poll(() => extensionAnnouncements(panel)).toContain('Extension voice enabled.');
    await panel.locator('#settings-toggle').click();
    await expect(panel.locator('#typed-command')).toBeHidden();
    const previousLive = await announcementEntries(panel);

    await panel.evaluate(() => { window.demoVoice.hold = 'Listening.'; });
    await panel.locator('#listen').click();
    await expect.poll(() => extensionAnnouncements(panel)).toContain('Listening.');
    expect(await voiceState(panel)).toMatchObject({ gumCalls: 0, starts: 0 });
    await panel.evaluate(() => {
      window.demoVoice.hold = 'You can ask';
      window.demoVoice.finish();
    });
    await expect(panel.locator('#mode-line')).toHaveText('Listening. Speak now.');
    await emitFinal(panel, 'help');
    await expect.poll(async () => (await extensionAnnouncements(panel)).join(' '))
      .toMatch(/I heard: help You can ask/u);
    await panel.getByRole('button', { name: '2 Pause' }).click();
    await expect.poll(() => panel.evaluate(() => window.demoVoice.stops)).toBe(1);

    await panel.evaluate(() => { window.demoVoice.fail = 'Listening.'; });
    await panel.locator('#listen').click();
    await expect(panel.locator('#extension-voice-error')).toContainText('Turn off Use extension voice');
    expect(await voiceState(panel)).toMatchObject({ gumCalls: 1, starts: 1 });
    expect(await announcementEntries(panel)).toEqual(previousLive);

    await panel.locator('#settings-toggle').click();
    await expect(tts).toBeChecked();
    await tts.uncheck();
    await expect(panel.locator('#extension-voice-error')).toBeHidden();
    await panel.locator('#settings-toggle').click();
    await panel.locator('#listen').click();
    await expect.poll(() => announcementEntries(panel)).toContain('Listening.');
    await expect.poll(async () => (await voiceState(panel)).starts).toBe(2);
  } finally {
    await context.close();
  }
});

test('typing and Listen interrupt extension speech without waiting for it to finish', async () => {
  const { context, extensionId } = await launch();
  try {
    await context.addInitScript(stubExtensionVoice);
    await resetMock();
    await openFixture(context, '/article');
    const panel = await openPanel(context, extensionId);
    await showDemoOptions(panel);
    await panel.getByRole('checkbox', { name: 'Enable typed commands' }).check();
    await panel.getByRole('checkbox', { name: 'Use extension voice' }).check();
    await expect.poll(() => extensionAnnouncements(panel)).toContain('Extension voice enabled.');
    await panel.locator('#settings-toggle').click();

    const command = panel.getByRole('textbox', { name: 'Command' });
    await panel.evaluate(() => { window.demoVoice.hold = 'You can ask'; });
    await command.fill('help');
    await command.press('Enter');
    await expect.poll(() => panel.evaluate(() => Boolean(window.demoVoice.pending))).toBe(true);

    // The engine intentionally never finishes on its own. Typing alone should
    // stop it, and Enter should produce the next response without using Pause.
    await command.pressSequentially('repeat');
    await expect.poll(() => panel.evaluate(() => window.demoVoice.stops), { timeout: 1_000 }).toBe(1);
    await command.press('Enter');
    await expect.poll(() => extensionAnnouncements(panel), { timeout: 1_000 }).toContain('There are no choices right now.');

    await command.fill('help');
    await command.press('Enter');
    await expect.poll(() => panel.evaluate(() => Boolean(window.demoVoice.pending))).toBe(true);
    await panel.locator('#listen').click();
    await expect.poll(() => extensionAnnouncements(panel), { timeout: 2_000 }).toContain('Listening.');
    await expect(panel.locator('#mode-line')).toHaveText('Listening. Speak now.');
    expect(await panel.evaluate(() => window.demoVoice.stops)).toBe(2);
  } finally {
    await context.close();
  }
});

test('the Listen shortcut interrupts a playing introduction', async () => {
  const { context, extensionId, worker } = await launch();
  try {
    await context.addInitScript(stubExtensionVoice);
    await openFixture(context, '/article');
    const panel = await openPanel(context, extensionId);
    await showDemoOptions(panel);
    await panel.getByRole('checkbox', { name: 'Use extension voice' }).check();
    await expect.poll(() => extensionAnnouncements(panel)).toContain('Extension voice enabled.');

    await panel.evaluate(() => { window.demoVoice.hold = 'Hi, I am AccessAssist'; });
    await panel.locator('#replay-intro').click();
    await expect.poll(() => panel.evaluate(() => Boolean(window.demoVoice.pending))).toBe(true);
    await sendIntent(worker, { id: 'listen-during-intro', mode: 'voice', source: 'command', tabId: 0 });
    await expect.poll(() => extensionAnnouncements(panel), { timeout: 2_000 }).toContain('Listening.');
    await expect(panel.locator('#mode-line')).toHaveText('Listening. Speak now.');
    expect(await panel.evaluate(() => window.demoVoice.stops)).toBe(1);
    expect((await extensionAnnouncements(panel)).at(-1)).toBe('Listening.');
  } finally {
    await context.close();
  }
});

test('extension voice gives each panel a playback deadline only while it owns speech', async () => {
  const { context, extensionId } = await launch();
  try {
    await context.addInitScript(stubExtensionVoice);
    const first = await context.newPage();
    const second = await context.newPage();
    await first.clock.install();
    for (const page of [first, second]) {
      await page.goto(`chrome-extension://${extensionId}/sidepanel.html?setup=1`);
      await page.evaluate(async () => {
        const { Speech } = await import(chrome.runtime.getURL('speech.js'));
        const speech = new Speech();
        speech.setExtensionVoice(true);
        window.demoSpeech = speech;
        window.demoOutcome = null;
      });
    }

    const longMessage = `First ${'announcement '.repeat(10).trim()}`;
    await first.evaluate((text) => {
      window.demoVoice.hold = 'First';
      window.demoVoice.stopAck = new Promise((resolve) => { window.demoVoice.acknowledgeStop = resolve; });
      void window.demoSpeech.announce(text).then((outcome) => { window.demoOutcome = outcome; });
    }, longMessage);
    await expect.poll(() => extensionAnnouncements(first)).toEqual([longMessage]);
    await second.evaluate(() => { void window.demoSpeech.announce('Cancelled while waiting'); });
    await second.clock.fastForward(8_000);
    expect(await second.evaluate(() => window.demoVoice.stops)).toBe(0);
    expect(await extensionAnnouncements(second)).toEqual([]);
    await second.evaluate(() => {
      window.demoSpeech.cancelQueue();
      void window.demoSpeech.announce('Second announcement');
    });

    await first.evaluate(() => window.demoVoice.pending({ type: 'start' }));
    await first.clock.fastForward(8_000);
    expect(await first.evaluate(() => window.demoVoice.stops)).toBe(0);
    expect(await extensionAnnouncements(second)).toEqual([]);
    await first.clock.fastForward(8_000);
    await expect.poll(() => first.evaluate(() => window.demoVoice.stops)).toBe(1);
    expect(await extensionAnnouncements(second)).toEqual([]);
    await first.evaluate(() => window.demoVoice.acknowledgeStop());
    await expect.poll(() => first.evaluate(() => window.demoOutcome?.reason)).toBe('extension-voice');
    await expect.poll(() => extensionAnnouncements(second)).toEqual(['Second announcement']);
    expect(await second.evaluate(() => window.demoVoice.stops)).toBe(0);
  } finally {
    await context.close();
  }
});

test('the setup tab speaks microphone retry instructions once per denied attempt', async () => {
  const { context, extensionId, worker } = await launch({ voice: { permission: 'denied', gum: 'deny' } });
  try {
    await context.addInitScript(stubExtensionVoice);
    await worker.evaluate(() => chrome.storage.local.set({ extensionVoice: true }));
    const setup = await context.newPage();
    await setup.goto(`chrome-extension://${extensionId}/sidepanel.html?setup=1`);
    const recovery = 'Microphone access is denied. Allow it in Chrome site settings and system settings, then choose Retry.';
    const status = setup.locator('#voice-status');
    await expect(status).toHaveText(recovery);
    await expect.poll(() => extensionAnnouncements(setup), { timeout: 2_000 }).toEqual([recovery]);
    await setup.getByRole('button', { name: '1 Retry' }).click();
    await expect.poll(async () => (await voiceState(setup)).gumCalls).toBe(1);
    await expect.poll(async () => (await extensionAnnouncements(setup)).filter((text) => text === recovery),
      { timeout: 2_000 }).toEqual([recovery, recovery]);
    expect(await status.getAttribute('role')).toBeNull();
    expect(await announcementEntries(setup)).toEqual([]);
  } finally {
    await context.close();
  }
});

test('cancelling a listen request during its prompt releases later announcements', async () => {
  const { context, extensionId } = await launch({ voice: { permission: 'granted' } });
  try {
    await context.addInitScript(stubExtensionVoice);
    await openFixture(context, '/article');
    const panel = await openPanel(context, extensionId);
    await showDemoOptions(panel);
    await panel.getByRole('checkbox', { name: 'Use extension voice' }).check();
    await expect.poll(() => extensionAnnouncements(panel)).toContain('Extension voice enabled.');
    await panel.locator('#settings-toggle').click();
    await panel.evaluate(() => { window.demoVoice.hold = 'Listening.'; });
    await panel.locator('#listen').click();
    await expect.poll(() => extensionAnnouncements(panel)).toContain('Listening.');
    await setPermission(panel, 'denied');
    await panel.evaluate(() => window.demoVoice.finish());
    await expect.poll(async () => (await extensionAnnouncements(panel)).join(' '), { timeout: 2_000 })
      .toContain('Microphone permission was revoked.');
    expect(await voiceState(panel)).toMatchObject({ gumCalls: 0, starts: 0 });
  } finally {
    await context.close();
  }
});
