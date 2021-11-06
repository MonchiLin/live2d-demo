import './style.css'
import * as PIXI from 'pixi.js'
import { Live2DModel, MotionPriority, config } from 'pixi-live2d-display/lib/cubism4'
import { createVoiceController } from './voice'

// ESM 模式下必须手动注册 Ticker，不然不会逐帧刷新，手臂还会叠出四只手（踩过坑）
Live2DModel.registerTicker(PIXI.Ticker)

// 关掉库自带的音频播放，统一交给我们自己的 voice.js 管，方便做口型和随时打断
config.sound = false

// 表情名字是对照 Haru 实际效果大概起的
const expList = [
  { id: 'f00', name: '微笑' },
  { id: 'f01', name: '开心' },
  { id: 'f04', name: '眯眼笑' },
  { id: 'f06', name: '害羞' },
  { id: 'f05', name: '惊讶' },
  { id: 'f02', name: '生气' },
  { id: 'f03', name: '委屈' },
  { id: 'f07', name: '无奈' }
]

const voiceList = [
  './models/Haru/sounds/haru_normal_01.wav',
  './models/Haru/sounds/haru_normal_02.wav',
  './models/Haru/sounds/haru_normal_03.wav',
  './models/Haru/sounds/haru_normal_04.wav'
]

const defalutExp = 'f00'
const canvas = document.getElementById('canvas')
const expBar = document.getElementById('expBar')
const speakBtn = document.getElementById('speakBtn')
const stopBtn = document.getElementById('stopBtn')
const micBtn = document.getElementById('micBtn')
const voiceTip = document.getElementById('voiceTip')
const expBtns = []

let model = null

const app = new PIXI.Application({
  view: canvas,
  width: window.innerWidth,
  height: window.innerHeight,
  transparent: true,
  antialias: true,
  autoDensity: true,
  resolution: Math.min(window.devicePixelRatio || 1, 2)
})

const voice = createVoiceController({
  onStateChange(state, reason) {
    if (state === 'speaking') {
      stopBtn.disabled = false
      voiceTip.textContent = '说话中...'
    } else if (state === 'interrupted') {
      stopBtn.disabled = true
      voiceTip.textContent = reason === 'mic' ? '已由麦克风打断' : '已打断'
    } else {
      stopBtn.disabled = true
      voiceTip.textContent = '空闲'
    }
  },
  onInterrupt() {
    // 语音被打断时同步停掉正在播的说话动作，切回待机
    if (model && model.internalModel && model.internalModel.motionManager) {
      model.internalModel.motionManager.stopAllMotions()
    }
  }
})

function setExpresion(id) {
  if (!model) return
  model.expression(id)
  for (let i = 0; i < expBtns.length; i++) {
    expBtns[i].classList.toggle('active', expBtns[i].dataset.id === id)
  }
}

function fitModel() {
  if (!model) return
  const w = window.innerWidth
  const h = window.innerHeight
  app.renderer.resize(w, h)

  const ow = model.internalModel.originalWidth || 2400
  const oh = model.internalModel.originalHeight || 4500

  const s = Math.min((h * 1.42) / oh, (w * 0.96) / ow)
  model.scale.set(s)
  model.anchor.set(0.5, 0.5)
  model.x = w * 0.5
  model.y = h * 0.67
}

expList.forEach((item) => {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'exp-btn'
  btn.dataset.id = item.id
  btn.textContent = item.name
  if (item.id === defalutExp) {
    btn.classList.add('active')
  }
  btn.addEventListener('click', () => {
    setExpresion(item.id)
  })
  expBar.appendChild(btn)
  expBtns.push(btn)
})

speakBtn.addEventListener('click', () => {
  if (!model) return
  // 连播 4 段自带语音，方便中途测试打断
  model.motion('TapBody', undefined, MotionPriority.FORCE)
  voice.speak(voiceList)
})

stopBtn.addEventListener('click', () => {
  voice.interrupt('button')
})

micBtn.addEventListener('click', async () => {
  try {
    const on = await voice.toggleMic()
    micBtn.textContent = on ? '麦打断: 开' : '麦打断: 关'
    micBtn.classList.toggle('active', on)
  } catch (err) {
    console.error(err)
    voiceTip.textContent = '麦克风开启失败'
  }
})

// 之前用 autoInteract: true 鼠标移到按钮上就不转头了，改成自己绑 window
Live2DModel.from('./models/Haru/Haru.model3.json', {
  autoInteract: false
}).then((m) => {
  model = m

  // 播动作的时候库默认会把表情 reset 回默认，改这里避免覆盖
  if (model.internalModel.motionManager && model.internalModel.motionManager.state) {
    model.internalModel.motionManager.state.shouldOverrideExpression = () => false
  }

  // 每帧提交模型前把音量算出来的口型写进 ParamMouthOpenY
  model.internalModel.on('beforeModelUpdate', () => {
    const mouth = voice.sampleMouth()
    if (mouth.active) {
      model.internalModel.coreModel.setParameterValueById('ParamMouthOpenY', mouth.value)
    }
  })

  app.stage.addChild(model)
  fitModel()
  setExpresion(defalutExp)

  window.addEventListener('mousemove', (e) => {
    model.focus(e.clientX, e.clientY)
  })

  canvas.addEventListener('click', (e) => {
    const hits = model.hitTest(e.clientX, e.clientY)
    // console.log('hit:', hits)
    if (hits.includes('Head') || hits.includes('Body')) {
      // 正在说话时点人物会直接打断上一句并切新动作新语音
      if (voice.isSpeaking()) {
        voice.interrupt('tap')
      }
      model.motion('TapBody', undefined, MotionPriority.FORCE)
      const rand = expList[Math.floor(Math.random() * expList.length)]
      setExpresion(rand.id)
      const clip = voiceList[Math.floor(Math.random() * voiceList.length)]
      voice.speak(clip)
    }
  })

  window.addEventListener('resize', fitModel)
}).catch((err) => {
  console.error('模型加载失败:', err)
})
