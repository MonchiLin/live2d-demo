// 用原生 Web Audio 管语音播放、口型同步和打断，不走库自带的 SoundManager（不好做中途掐断）

const VAD_THRESHOLD = 0.045
const VAD_HOLD_MS = 80
const SPEAK_GRACE_MS = 250

export function createVoiceController(opts = {}) {
  const onStateChange = opts.onStateChange || (() => {})
  const onInterrupt = opts.onInterrupt || (() => {})

  let ctx = null
  let analyser = null
  let playData = null
  const bufferCache = new Map()

  let queue = []
  let playToken = 0
  let currentSource = null
  let currentGain = null
  let speaking = false
  let speakStartAt = 0

  let mouthVal = 0
  let closeFrames = 0

  // 麦克风人声检测（简易能量阈值 VAD）
  let micActive = false
  let micStream = null
  let micSource = null
  let micAnalyser = null
  let micData = null
  let micRaf = 0
  let vadHitAt = 0
  let vadRms = 0

  function ensureCtx() {
    if (!ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext
      ctx = new AudioCtx()
      analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      analyser.connect(ctx.destination)
      playData = new Uint8Array(analyser.fftSize)
    }
    if (ctx.state === 'suspended') {
      return ctx.resume()
    }
    return Promise.resolve()
  }

  function calcRms(buf) {
    let sum = 0
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128
      sum += v * v
    }
    return Math.sqrt(sum / buf.length)
  }

  async function loadBuffer(url) {
    if (bufferCache.has(url)) {
      return bufferCache.get(url)
    }
    const res = await fetch(url)
    if (!res.ok) {
      throw new Error('音频加载失败: ' + url)
    }
    const arr = await res.arrayBuffer()
    const audioBuf = await ctx.decodeAudioData(arr)
    bufferCache.set(url, audioBuf)
    return audioBuf
  }

  function stopActiveSource() {
    if (!currentSource) return
    const src = currentSource
    const gain = currentGain
    currentSource = null
    currentGain = null
    src.onended = null
    try {
      if (gain && ctx) {
        // 20ms 淡出防爆音
        const now = ctx.currentTime
        gain.gain.cancelScheduledValues(now)
        gain.gain.setValueAtTime(gain.gain.value, now)
        gain.gain.linearRampToValueAtTime(0, now + 0.02)
        src.stop(now + 0.025)
      } else {
        src.stop()
      }
    } catch (e) {
      // 已经播完的 node 再 stop 会抛错，忽略掉
    }
  }

  async function playNext(token) {
    if (token !== playToken) return
    if (queue.length === 0) {
      speaking = false
      currentSource = null
      currentGain = null
      onStateChange('idle')
      return
    }

    const url = queue.shift()
    let audioBuf = null
    try {
      audioBuf = await loadBuffer(url)
    } catch (err) {
      console.error(err)
      if (token === playToken) {
        playNext(token)
      }
      return
    }

    // 用自增 token 防一下 fetch / decode 还没回来就被打断的竞态
    if (token !== playToken) return

    const src = ctx.createBufferSource()
    const gain = ctx.createGain()
    src.buffer = audioBuf
    gain.gain.value = 1

    src.connect(gain)
    gain.connect(analyser)

    currentSource = src
    currentGain = gain

    src.onended = () => {
      if (token !== playToken) return
      currentSource = null
      currentGain = null
      playNext(token)
    }

    src.start(0)
  }

  async function speak(urls) {
    const list = Array.isArray(urls) ? urls.slice() : [urls]
    if (list.length === 0) return

    // 如果正在说话，先掐断上一句再播新的
    if (speaking || currentSource || queue.length > 0) {
      queue = []
      stopActiveSource()
    }

    const token = ++playToken
    speaking = true
    speakStartAt = performance.now()
    vadHitAt = 0
    closeFrames = 0
    onStateChange('speaking')

    try {
      await ensureCtx()
    } catch (err) {
      console.error(err)
      if (token === playToken) {
        speaking = false
        onStateChange('idle')
      }
      return
    }

    if (token !== playToken) return

    queue = list
    playNext(token)
  }

  function interrupt(reason = 'manual') {
    if (!speaking && !currentSource && queue.length === 0) {
      return false
    }
    playToken++
    queue = []
    speaking = false
    vadHitAt = 0
    stopActiveSource()

    // 打断后强制几帧把嘴闭上，免得卡在张嘴状态
    mouthVal = 0
    closeFrames = 8
    onStateChange('interrupted', reason)
    onInterrupt(reason)
    return true
  }

  function sampleMouth() {
    if (speaking && analyser && playData) {
      analyser.getByteTimeDomainData(playData)
      const rms = calcRms(playData)
      const raw = rms < 0.012 ? 0 : Math.min(1, (rms - 0.012) * 7.5)
      mouthVal += (raw - mouthVal) * 0.4
      return { active: true, value: mouthVal }
    }

    if (mouthVal > 0.005 || closeFrames > 0) {
      mouthVal *= 0.5
      if (mouthVal < 0.005) mouthVal = 0
      if (closeFrames > 0) closeFrames--
      return { active: true, value: mouthVal }
    }

    return { active: false, value: 0 }
  }

  function loopMic() {
    if (!micActive || !micAnalyser || !micData) return
    micAnalyser.getByteTimeDomainData(micData)
    const rms = calcRms(micData)
    // 平滑一下能量包络，避免人声字间短停顿导致一直重算
    vadRms = vadRms * 0.7 + rms * 0.3
    const now = performance.now()

    if (speaking && now - speakStartAt > SPEAK_GRACE_MS) {
      if (vadRms > VAD_THRESHOLD) {
        if (!vadHitAt) {
          vadHitAt = now
        } else if (now - vadHitAt >= VAD_HOLD_MS) {
          vadHitAt = 0
          vadRms = 0
          interrupt('mic')
        }
      } else {
        vadHitAt = 0
      }
    } else {
      vadHitAt = 0
    }

    micRaf = requestAnimationFrame(loopMic)
  }

  async function startMic() {
    if (micActive) return true
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('当前环境不支持麦克风 API')
    }
    await ensureCtx()
    // 开了回声消除，不然音响放出来的声音会把麦克风自己触发打断
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    })
    micSource = ctx.createMediaStreamSource(micStream)
    micAnalyser = ctx.createAnalyser()
    micAnalyser.fftSize = 512
    micData = new Uint8Array(micAnalyser.fftSize)
    micSource.connect(micAnalyser)
    micActive = true
    vadHitAt = 0
    loopMic()
    return true
  }

  function stopMic() {
    micActive = false
    vadHitAt = 0
    if (micRaf) {
      cancelAnimationFrame(micRaf)
      micRaf = 0
    }
    if (micSource) {
      try { micSource.disconnect() } catch (e) {}
      micSource = null
    }
    if (micStream) {
      micStream.getTracks().forEach((t) => t.stop())
      micStream = null
    }
    micAnalyser = null
    micData = null
  }

  async function toggleMic() {
    if (micActive) {
      stopMic()
      return false
    }
    await startMic()
    return true
  }

  return {
    speak,
    interrupt,
    sampleMouth,
    toggleMic,
    isSpeaking: () => speaking,
    isMicOn: () => micActive
  }
}
