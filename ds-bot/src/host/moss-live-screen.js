const request = { action: 'media.configure', profile: 'standard', playback: 'client', input_audio: { format: 'pcm16' },
  output_audio: { format: 'pcm16', sample_rate: 48000 }, video: { stream: { codecs: ['vp8'], fps: 5, bitrate_kbps: 450, max_long_side: 960, keyframe_interval_ms: 2000 } } }
const configured = stream => stream?.codec === 'vp8' && Number.isInteger(stream.fps) && stream.fps >= 1 && stream.fps <= 5
  && Number.isInteger(stream.bitrate_kbps) && stream.bitrate_kbps >= 16 && stream.bitrate_kbps <= 450
  && Number.isInteger(stream.max_long_side) && stream.max_long_side >= 64 && stream.max_long_side <= 960
  && Number.isInteger(stream.keyframe_interval_ms) && stream.keyframe_interval_ms >= 100 && stream.keyframe_interval_ms <= 10_000

export function createMossLiveScreenRelay({ valid, upstream, local, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now }) {
  let tagged = false, pending = false, enabled = false, config = null, closed = false, timer, first = true, samples = -1
  const started = now()
  let creditAt = started, credit = 1024 * 1024
  const current = () => !closed && valid()
  const resetPending = () => { pending = false; if (timer !== undefined) clearTimer(timer); timer = undefined }
  const unavailable = () => {
    resetPending(); config = null
    if (current()) local({ kind: 'screen-error', code: 'screen_unavailable' })
  }
  return {
    get enabled() { return enabled },
    audio(bytes) {
      if (!tagged) return bytes
      const frame = new Uint8Array(bytes.length + 1); frame.set(bytes, 1); return frame
    },
    client(message) {
      if (!current() || !message || typeof message !== 'object') return false
      if (message.action === 'screen.prepare') {
        if (Object.keys(message).length !== 1 || pending || enabled) return false
        if (!tagged) {
          if (!upstream({ action: 'media.mode', binary_protocol: 'tagged-v1' })) return false
          tagged = true
        }
        pending = true; config = null
        timer = setTimer(unavailable, 10_000); timer?.unref?.()
        if (!upstream(structuredClone(request))) { resetPending(); return false }
        return true
      }
      if (message.action === 'screen.state') {
        if (Object.keys(message).some(key => !['action', 'enabled'].includes(key)) || typeof message.enabled !== 'boolean'
          || (message.enabled && (!config || pending))) return false
        if (enabled === message.enabled) return true
        if (!upstream({ action: 'video.state', source: 'screen', enabled: message.enabled, audio: false })) return false
        enabled = message.enabled
        if (enabled) first = true
        return true
      }
      if (message.action !== 'screen.frame' || !enabled || !config || Object.keys(message).some(key => !['action', 'captureSamples', 'keyFrame', 'data'].includes(key))
        || !Number.isSafeInteger(message.captureSamples) || message.captureSamples < 0
        || message.captureSamples > Math.max(0, now() - started + 5000) * 16
        || (samples >= 0 && message.captureSamples - samples < Math.ceil(16000 / config.fps))
        || typeof message.keyFrame !== 'boolean' || (first && !message.keyFrame)
        || typeof message.data !== 'string' || !message.data.length || message.data.length > 700_000 || message.data.length % 4
        || /[^A-Za-z0-9+/=]/.test(message.data)) return false
      const bytes = Buffer.from(message.data, 'base64')
      if (!bytes.length || bytes.length > 512 * 1024 || bytes.toString('base64') !== message.data) return false
      const at = now()
      credit = Math.min(1024 * 1024, credit + Math.max(0, at - creditAt) * config.bitrate_kbps / 8)
      creditAt = at
      if (bytes.length > credit) return false
      const packet = Buffer.allocUnsafe(bytes.length + 10)
      packet[0] = 6; packet.writeBigUInt64LE(BigInt(message.captureSamples), 1); packet[9] = message.keyFrame ? 1 : 0; bytes.copy(packet, 10)
      if (!upstream(packet)) return false
      credit -= bytes.length
      first = false; samples = message.captureSamples
      return true
    },
    server(message) {
      if (!current() || !pending || message.action !== 'media.configured') return false
      const data = message.data ?? {}
      if (data.error !== '' || data.playback !== 'client'
        || data.input_audio?.format !== 'pcm16' || data.input_audio.sample_rate !== 16000 || data.input_audio.channels !== 1
        || data.output_audio?.format !== 'pcm16' || data.output_audio.sample_rate !== 48000 || data.output_audio.channels !== 1
        || !configured(data.video?.stream)) { unavailable(); return true }
      config = { codec: data.video.stream.codec, fps: data.video.stream.fps, bitrate_kbps: data.video.stream.bitrate_kbps,
        max_long_side: data.video.stream.max_long_side, keyframe_interval_ms: data.video.stream.keyframe_interval_ms }
      resetPending()
      local({ kind: 'screen-configured', config })
      return true
    },
    close() {
      const notify = enabled && current()
      closed = true; enabled = false; config = null; resetPending()
      if (notify) { try { upstream({ action: 'video.state', source: 'screen', enabled: false, audio: false }) } catch { /* connection closing stops metering */ } }
    },
  }
}
