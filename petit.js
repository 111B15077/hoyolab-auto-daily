import { createHash, randomUUID } from 'node:crypto'
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

const codesUrl = 'https://hoyo-codes.seria.moe/codes?game=hyg'
const redeemUrl = 'https://hyg-sdk-os.hoyoverse.com/common/apicdkey/api/webExchangeCdkeyRisk'
const userAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const regionAliases = {
  os_asia: 'prod_official_asia',
  os_usa: 'prod_official_us',
  os_euro: 'prod_official_eu',
  os_cht: 'prod_official_cht',
}
const authCookieNames = ['cookie_token_v2', 'account_id_v2', 'account_mid_v2', 'cookie_token', 'account_id']

export async function redeemPetitCodes(cookies) {
  const uid = process.env.PETIT_UID?.trim()
  if (!uid) return []
  const log = message => console.log(`PETIT redemption: ${message}`)

  if (!/^\d+$/.test(uid)) {
    log('PETIT_UID must contain only digits. Skipping redemption.')
    return []
  }
  const configuredRegion = process.env.PETIT_REGION?.trim() || 'os_asia'
  const region = Object.hasOwn(regionAliases, configuredRegion) ? regionAliases[configuredRegion] : configuredRegion
  if (!Object.values(regionAliases).includes(region)) {
    log('PETIT_REGION is not a supported Petit Planet server. Skipping redemption.')
    return []
  }

  const cookie = process.env.PETIT_COOKIE?.trim() || (cookies.length === 1 ? cookies[0] : '')
  if (!cookie || /[\r\n]/.test(cookie)) {
    log('Set PETIT_COOKIE to a single account cookie when COOKIE contains multiple accounts.')
    return []
  }
  const auth = new Map()
  for (const entry of cookie.split(';')) {
    const delimiter = entry.indexOf('=')
    if (delimiter < 1) continue
    const name = entry.slice(0, delimiter).trim()
    const value = entry.slice(delimiter + 1).trim()
    if (authCookieNames.includes(name) && value) auth.set(name, value)
  }
  if (!(auth.has('cookie_token_v2') && auth.has('account_id_v2')) &&
      !(auth.has('cookie_token') && auth.has('account_id'))) {
    log('Add cookie_token_v2 and account_id_v2 to COOKIE or set PETIT_COOKIE with redemption credentials.')
    return []
  }

  const historyFile = process.env.PETIT_HISTORY_FILE
  const account = createHash('sha256')
    .update(JSON.stringify([region, uid, auth.get('account_id_v2') ?? auth.get('account_id')]))
    .digest('hex')
  let history = {}
  if (historyFile) {
    try {
      const saved = JSON.parse(await readFile(historyFile, 'utf8'))
      if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) {
        throw new Error('Invalid history')
      }
      history = saved
    } catch (error) {
      if (error.code !== 'ENOENT') {
        log('Could not read the redemption history. Skipping redemption for this run.')
        return []
      }
    }
  }
  const savedCodes = history[account] ?? []
  if (!Array.isArray(savedCodes) || savedCodes.some(code => typeof code !== 'string')) {
    log('Invalid redemption history for this character. Skipping redemption for this run.')
    return []
  }
  const completed = new Set(savedCodes)
  const previousCount = completed.size

  let codes
  try {
    const response = await fetch(codesUrl, {
      headers: { accept: 'application/json', 'user-agent': userAgent },
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      log(`Code list returned HTTP ${response.status}.`)
      return []
    }
    const json = await response.json()
    const list = json?.codes ?? json?.data?.codes
    if (!Array.isArray(list)) {
      log('Code list response did not contain a codes array.')
      return []
    }
    codes = [...new Set(list
      .map(entry => typeof entry === 'string' ? entry : entry?.code)
      .filter(code => typeof code === 'string')
      .map(code => code.trim())
      .filter(code => /^[a-z0-9@_-]{1,80}$/i.test(code)))]
  } catch {
    log('Could not fetch or parse the code list.')
    return []
  }
  if (codes.length === 0) {
    log('No codes available.')
    return []
  }

  const pending = codes.filter(code => !completed.has(code))
  const skipped = codes.length - pending.length
  if (skipped > 0) log(`Skipped ${skipped} previously recorded code(s).`)

  const successes = []
  const headers = {
    'content-type': 'application/json',
    cookie: [...auth].map(([name, value]) => `${name}=${value}`).join('; '),
    origin: 'https://planet.hoyoverse.com',
    referer: 'https://planet.hoyoverse.com/',
    'user-agent': userAgent,
  }
  const deviceUuid = randomUUID()

  for (const [index, code] of pending.entries()) {
    if (index > 0) await delay(5000)
    try {
      const response = await fetch(redeemUrl, {
        method: 'POST',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          uid,
          region,
          lang: 'zh-tw',
          cdkey: code,
          game_biz: 'hyg_global',
          platform: '4',
          device_uuid: deviceUuid,
          t: Date.now(),
        }),
      })
      if (!response.ok) {
        log(`${code} — HTTP ${response.status}`)
        if ([401, 403, 429].includes(response.status)) break
        continue
      }
      const result = await response.json()
      const retcode = String(result?.retcode)
      if (result?.data?.gee_test_param?.should_pop_verify) {
        log(`${code} — Verification required. Redeem on the official website.`)
        break
      }
      if (retcode === '0') {
        log(`${code} — Redeemed successfully`)
        successes.push(code)
        completed.add(code)
        continue
      }
      if (!/^-?\d+$/.test(retcode)) {
        log(`${code} — Unexpected redemption response`)
        continue
      }
      const rawMessage = typeof result.message === 'string' ? result.message : ''
      const message = [...auth.values(), uid].reduce(
        (value, secret) => value.replaceAll(secret, '[redacted]'), rawMessage
      ).replace(/[\r\n\u2028\u2029]+/g, ' ').slice(0, 200)
      const statusByCode = {
        '-2001': 'Invalid or expired code',
        '-2003': 'Invalid or expired code',
        '-2016': 'Rate limit reached',
        '-2017': 'Already redeemed',
      }
      const status = message || statusByCode[retcode] || 'Redemption failed'
      log(`${code} — ${status} (retcode ${retcode})`)
      if (retcode === '-2017') completed.add(code)
      if (retcode === '-100' || retcode === '-2016') break
    } catch {
      log(`${code} — Request failed or returned invalid JSON`)
    }
  }

  if (historyFile && completed.size > previousCount) {
    history[account] = [...completed]
    try {
      const stagingFile = `${historyFile}.${randomUUID()}.tmp`
      await writeFile(stagingFile, JSON.stringify(history) + '\n')
      await rename(stagingFile, historyFile)
      if (process.env.GITHUB_OUTPUT) {
        await appendFile(process.env.GITHUB_OUTPUT, 'petit_history_updated=true\n')
      }
      log(`Recorded ${completed.size - previousCount} completed code(s).`)
    } catch {
      log('Could not save the redemption history.')
    }
  }

  return successes
}
