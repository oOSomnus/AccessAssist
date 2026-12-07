const VOICE_LOOKUP_TIMEOUT_MS = 2_000;
const PLAYBACK_GRACE_MS = 4_000;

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
    function finish(success) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve(success);
    }
    function stop() {
      finish(false);
      try { tts.stop(); } catch {}
    }
    const timer = setTimeout(stop, PLAYBACK_GRACE_MS + text.length * 80);
    signal.addEventListener('abort', stop, { once: true });
    try {
      Promise.resolve(tts.speak(text, {
        lang: voice.lang,
        voiceName: voice.voiceName,
        ...(voice.extensionId ? { extensionId: voice.extensionId } : {}),
        enqueue: true,
        requiredEventTypes: ['end'],
        onEvent: ({ type }) => {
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
  if (!tts || signal.aborted) return false;
  const voice = await localVoice(tts, lang, signal);
  if (!voice || signal.aborted) return false;
  // Bound the time an unresponsive utterance can hold the queue. Prefer a
  // whitespace boundary and keep Unicode characters intact when splitting.
  for (const part of text.match(/.{1,599}(?:\s|$)|.{1,600}/gsu) ?? []) {
    const chunk = part.trim();
    if (!chunk) continue;
    if (signal.aborted || !(await speakChunk(tts, chunk, voice, signal))) return false;
  }
  return !signal.aborted;
}
