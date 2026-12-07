const VOICE_LOOKUP_TIMEOUT_MS = 2_000;
const PLAYBACK_GRACE_MS = 4_000;
const PLAYBACK_LOCK = 'accessassist-extension-voice';

function localVoice(tts, lang, signal) {
  return new Promise((resolve) => {
    const stop = () => finish([]);
    const timer = setTimeout(stop, VOICE_LOOKUP_TIMEOUT_MS);
    function finish(voices) {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      const language = lang.toLowerCase();
      const prefix = language.split('-')[0];
      const local = voices.filter((voice) => voice.remote === false && voice.voiceName && voice.eventTypes?.includes('end'));
      resolve(local.find((voice) => voice.lang?.toLowerCase() === language)
        ?? local.find((voice) => voice.lang?.toLowerCase().split('-')[0] === prefix));
    }
    signal.addEventListener('abort', stop, { once: true });
    Promise.resolve().then(() => tts.getVoices()).then(finish).catch(stop);
  });
}

function speakChunk(tts, text, voice, signal) {
  return new Promise((resolve) => {
    let finished = false;
    let started = false;
    const budget = PLAYBACK_GRACE_MS + text.length * 80;
    let timer = setTimeout(stop, budget);
    function cleanup() {
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
    function finish(success) {
      if (finished) return;
      cleanup();
      resolve(success);
    }
    async function stop() {
      if (finished) return;
      cleanup();
      try {
        tts.stop();
        // A browser round trip keeps the lock held until Chrome processes stop().
        await tts.isSpeaking?.();
      } catch {}
      resolve(false);
    }
    signal.addEventListener('abort', stop, { once: true });
    try {
      Promise.resolve(tts.speak(text, {
        lang: voice.lang,
        voiceName: voice.voiceName,
        ...(voice.extensionId ? { extensionId: voice.extensionId } : {}),
        enqueue: true,
        requiredEventTypes: ['end'],
        onEvent: ({ type }) => {
          if (finished) return;
          if (type === 'start' && !started) {
            started = true;
            clearTimeout(timer);
            timer = setTimeout(stop, budget);
          }
          if (type === 'end') finish(true);
          if (['error', 'interrupted', 'cancelled'].includes(type)) finish(false);
        },
      })).catch(() => finish(false));
    } catch {
      finish(false);
    }
  });
}

export async function playExtensionVoice(text, lang, signal) {
  const tts = globalThis.chrome?.tts;
  const locks = globalThis.navigator?.locks;
  if (!tts || !locks || signal.aborted) return false;
  const voice = await localVoice(tts, lang, signal);
  if (!voice || signal.aborted) return false;
  try {
    // Keep other panels out of Chrome's TTS queue because stop() flushes it.
    // Waiting for the lock never starts a playback timer or calls stop().
    return await locks.request(PLAYBACK_LOCK, { signal }, async () => {
      // Prefer a whitespace boundary and keep Unicode characters intact.
      for (const part of text.match(/.{1,599}(?:\s|$)|.{1,600}/gsu) ?? []) {
        const chunk = part.trim();
        if (!chunk) continue;
        if (signal.aborted || !(await speakChunk(tts, chunk, voice, signal))) return false;
      }
      return !signal.aborted;
    });
  } catch {
    return false;
  }
}
