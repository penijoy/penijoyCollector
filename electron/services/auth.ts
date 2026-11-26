import { BrowserWindow, type Session } from 'electron'
import { COLLECTOR_UA, BASE_URL } from './api'

const isDev = !!process.env['VITE_DEV_SERVER_URL']
const LOGIN_URL = `${BASE_URL}/index.php?link=member/member/login`
const LOGIN_TIMEOUT_MS = 30_000

export interface PenijoyLoginCredentials {
  email: string
  password: string
}

export interface PenijoyLoginResult {
  ok: boolean
  message: string
}

/** Penijoy login API response shape */
interface LoginApiResponse {
  result: 0 | 1
  returnAction: string
  actionData: {
    html?: string
    text?: string
    url?: string
  }
}

/**
 * Log in to Penijoy with a hidden BrowserWindow.
 *
 * Flow:
 *  1. Load the login page (real Chromium passes Cloudflare and issues csrf_token)
 *  2. After did-finish-load, POST via AJAX with executeJavaScript in the page context
 *     (same session, cookies, and TLS fingerprint — bypasses Cloudflare bot detection)
 *  3. Parse the JSON response: result 1 = success, 0 = failure
 *  4. Session cookies are stored in persist:penijoy and included automatically by later apiFetch() calls
 */
export function loginWithBrowserWindow(
  credentials: PenijoyLoginCredentials,
  ses: Session
): Promise<PenijoyLoginResult> {
  return new Promise((resolve) => {
    const { email, password } = credentials

    if (!email?.trim() || !password) {
      resolve({ ok: false, message: 'Please enter your email and password.' })
      return
    }

    const loginWin = new BrowserWindow({
      show: false,
      webPreferences: {
        session: ses,
        nodeIntegration: false,
        contextIsolation: true,
      },
    })

    const finish = (result: PenijoyLoginResult) => {
      clearTimeout(timer)
      if (!loginWin.isDestroyed()) loginWin.destroy()
      resolve(result)
    }

    const timer = setTimeout(
      () => finish({ ok: false, message: 'Login timed out. Please try again.' }),
      LOGIN_TIMEOUT_MS
    )

    loginWin.webContents.on('did-finish-load', async () => {
      const url = loginWin.webContents.getURL()
      // Redirect to a penijoy.com (or dev server) page that is not the login page = already logged in
      if (!/member\/member\/login/i.test(url)) {
        const isKnownHost = isDev
          ? url.startsWith('http://192.168.0.104')
          : /penijoy\.com/i.test(url)
        if (isKnownHost) {
          finish({ ok: true, message: 'Login successful.' })
        }
        return
      }

      try {
        // Run the AJAX POST in the BrowserWindow context (real Chromium)
        // so session cookies and the TLS fingerprint stay identical to the browser
        const raw: string = await loginWin.webContents.executeJavaScript(`
          (async function () {
            var csrfInput = document.querySelector('input[name="csrf_token"]');
            if (!csrfInput) return JSON.stringify({ _err: 'csrf-not-found' });
            var body = new URLSearchParams({
              redirect:    '',
              csrf_token:  csrfInput.value,
              website:     '',
              dataType:    'json',
              email:       ${JSON.stringify(email.trim())},
              pw:          ${JSON.stringify(password)},
              auto_login:  '1'
            });
            try {
              var res  = await fetch(window.location.href, {
                method:  'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body:    body.toString()
              });
              var json = await res.json();
              return JSON.stringify(json);
            } catch (e) {
              return JSON.stringify({ _err: String(e.message) });
            }
          })()
        `)

        console.log(raw)

        const data = JSON.parse(raw) as LoginApiResponse & { _err?: string }

        if (data._err) {
          finish({ ok: false, message: `Login error: ${data._err}` })
          return
        }

        if (data.result === 1) {
          finish({ ok: true, message: 'Login successful.' })
        } else {
          const msg =
            data.actionData?.html?.trim() ||
            data.actionData?.text?.trim() ||
            'Invalid email or password.'
          finish({ ok: false, message: msg })
        }
      } catch (err) {
        finish({
          ok: false,
          message: err instanceof Error ? err.message : 'An error occurred during login.',
        })
      }
    })

    loginWin.webContents.on('did-fail-load', (_e, code, desc) => {
      finish({ ok: false, message: `Page load failed: ${desc} (${code})` })
    })

    loginWin.webContents.setUserAgent(COLLECTOR_UA)
    loginWin.loadURL(LOGIN_URL)
  })
}
