import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openMacProfile } from './mac-profile.ts'
import { startGateway } from './server.ts'
import { startPublicTunnel } from './public-tunnel.ts'
import { PublicVerificationError, verifyPublicGateway } from './public-verification.ts'

const keychainHelper = fileURLToPath(new URL('../../gateway-credential', import.meta.url))
async function keychain(command: 'read' | 'prompt', signal: AbortSignal): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)(keychainHelper, [command], { signal, maxBuffer: 8192 })
    return stdout.trim() || undefined
  } catch (error) {
    if ((error as { code?: number }).code !== 3 && !signal.aborted) {
      console.log('暂时无法读取 Mac 钥匙串。可以使用本机已登录的 Claude 或 ANTHROPIC_API_KEY。')
    }
    return undefined
  }
}

async function main(): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('此启动器需要 macOS。')
  process.umask(0o077)
  const profile = openMacProfile(join(homedir(), 'Library', 'Application Support', 'Claude Gateway'))
  const instance = randomUUID()
  const server = startGateway(profile.config, instance)
  try {
    await once(server, 'listening')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      throw new Error('本机 8787 端口已使用，请检查已打开的 Claude Gateway 窗口。')
    }
    throw error
  }
  const shutdown = new AbortController()
  const stop = () => shutdown.abort()
  const signals = ['SIGHUP', 'SIGTERM', 'SIGINT'] as const
  for (const signal of signals) process.once(signal, stop)
  const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY })
  terminal.on('SIGINT', stop)
  terminal.on('close', stop)
  let baseURL: string | undefined
  let currentClient = profile.primary
  let previous: AbortController | undefined
  let enteringCredential = false
  let offeredSetup = false

  async function configureCredential(): Promise<void> {
    if (enteringCredential || shutdown.signal.aborted) return
    enteringCredential = true
    try {
      const key = await keychain('prompt', shutdown.signal)
      if (key && !shutdown.signal.aborted) {
        process.env.ANTHROPIC_API_KEY = key
        void check()
      }
    } finally {
      enteringCredential = false
    }
  }

  async function check(): Promise<void> {
    previous?.abort()
    const attempt = new AbortController()
    previous = attempt
    const signal = AbortSignal.any([attempt.signal, shutdown.signal])
    const url = baseURL
    const id = currentClient
    if (!url || signal.aborted) return
    console.log('正在通过公网验证本机实例、客户密钥和 Claude 流式回复……')
    try {
      const key = profile.clientKey(id)
      for (let i = 1; ; i++) {
        try {
          await verifyPublicGateway({ baseURL: url, instanceId: instance, clientKey: key, signal })
          break
        } catch (error) {
          // DNS and TLS may take a moment after the SSH service allocates a name.
          if (signal.aborted || i >= 4 || !(error instanceof PublicVerificationError) || error.stage !== 'health') throw error
          await sleep(1500 * i, undefined, { signal })
        }
      }
      if (!signal.aborted && baseURL === url) {
        console.log('\n公网验证成功')
        console.log(`客户端：${id}\nBase URL：${url}\nMessages 接口：${url}/v1/messages`)
        if (process.stdout.isTTY) console.log(`客户端密钥：${key}`)
        console.log('请保持本窗口打开。给另一位使用者发放独立密钥，输入 client 名称。\n')
      }
    } catch (error) {
      if (signal.aborted) return
      console.log(error instanceof PublicVerificationError ? error.message : '未能验证此客户端的配置。')
      if (error instanceof PublicVerificationError && error.stage === 'model') {
        console.log('检查 Claude 登录、模型额度或网络。首次配置上游 API 密钥可输入 auth，保存后会再次验证。')
        if (!offeredSetup && !process.env.ANTHROPIC_API_KEY && process.stdin.isTTY) {
          offeredSetup = true
          console.log('正在打开上游凭据输入框。如已有有效登录，可取消并检查网络或额度。')
          await configureCredential()
          return
        }
      }
      console.log('本次未就绪。输入 retry 可重新验证。')
    }
  }

  function newAddress(url: string): void {
    if (shutdown.signal.aborted || baseURL === url) return
    if (baseURL) console.log('公网地址已变更，原验证结果已失效。')
    baseURL = url
    void check()
  }

  terminal.on('line', (input) => {
    const [command, id, extra] = input.trim().split(/\s+/)
    if (command === 'quit') return stop()
    if (command === 'auth') {
      void configureCredential()
      return
    }
    if (command === 'client' && id && !extra) {
      try {
        profile.clientKey(id, true)
        currentClient = id
      } catch {
        console.log('创建客户端失败。ID 需为 1–64 位字母、数字、点、下划线或短横线，以字母或数字开头。')
        return
      }
    } else if (command !== 'retry') {
      console.log('可用命令：retry 重新验证，auth 配置 Claude，client 名称 获取独立接入信息，quit 退出。')
      return
    }
    if (baseURL) void check()
    else console.log('正在等待公网地址。')
  })

  try {
    if (!process.env.ANTHROPIC_API_KEY) {
      const saved = await keychain('read', shutdown.signal)
      if (saved) process.env.ANTHROPIC_API_KEY = saved
    }
    console.log('正在申请临时公网 HTTP 地址。公网 HTTP 会明文传输客户密钥和对话。验证会使用一次真实 Claude 调用。')
    console.log('如需输入上游 API 密钥，输入 auth。按 Ctrl+C 关闭网关。')
    let delayMs = 2000
    while (!shutdown.signal.aborted) {
      try {
        const tunnel = await startPublicTunnel(profile.config.port, newAddress, shutdown.signal)
        newAddress(tunnel.url)
        await tunnel.closed
        delayMs = 2000
      } catch {
        if (!shutdown.signal.aborted) console.log('隧道未能取得 HTTP 地址，请检查网络是否允许连接 localhost.run 的 SSH 服务。')
      }
      previous?.abort()
      baseURL = undefined
      if (shutdown.signal.aborted) break
      console.log(`公网入口已离线，${delayMs / 1000} 秒后重新连接。恢复后将验证新地址。`)
      await sleep(delayMs, undefined, { signal: shutdown.signal }).catch(() => {})
      delayMs = Math.min(delayMs * 2, 60_000)
    }
  } finally {
    stop()
    previous?.abort()
    terminal.close()
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
    for (const signal of signals) process.off(signal, stop)
  }
}

main().catch(error => {
  const code = (error as NodeJS.ErrnoException).code
  console.error(code ? `启动失败（${code}）。请检查本机端口和应用数据目录。` : error.message)
  process.exitCode = 1
})
