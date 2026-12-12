/**
 * Email via SMTP (nodemailer). Configure in .env:
 *   SMTP_HOST, SMTP_PORT (587), SMTP_USER, SMTP_PASS, SMTP_SECURE (1 for port 465), MAIL_FROM
 * Without SMTP_HOST, emails are printed to the server console instead (handy in development).
 * Sending never throws: a failed email must not fail the request that triggered it.
 */
const nodemailer = require("nodemailer")

let transport = null
const getTransport = () => {
    if( !process.env.SMTP_HOST ) return null
    if( !transport ) {
        transport = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: Number(process.env.SMTP_PORT) || 587,
            secure: process.env.SMTP_SECURE === '1',
            auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
        })
    }
    return transport
}

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/** Simple branded layout. lines: plain strings (escaped); link: optional { url, label } button */
const layout = ({ heading, lines = [], link }) => `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#1f2937">
  <h2 style="margin:0 0 16px;font-size:20px">${escapeHtml(heading)}</h2>
  ${lines.map(l => `<p style="margin:0 0 10px;line-height:1.5">${escapeHtml(l)}</p>`).join('')}
  ${link ? `<p style="margin:20px 0"><a href="${escapeHtml(link.url)}" style="background:#0d9488;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;display:inline-block">${escapeHtml(link.label)}</a></p>` : ''}
  <p style="margin:24px 0 0;font-size:12px;color:#9ca3af">Sent by Connect My Service POS</p>
</div>`

const sendMail = async ({ to, subject, heading, lines = [], link }) => {
    if( !to ) return false
    const text = [heading, '', ...lines, ...(link ? ['', `${link.label}: ${link.url}`] : [])].join('\n')
    const t = getTransport()
    if( !t ) {
        console.log(`[mail:console] To: ${to} | ${subject}\n${text}\n`)
        return true
    }
    try {
        await t.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to, subject, text, html: layout({ heading, lines, link }) })
        return true
    } catch (e) {
        console.error(`Email to ${to} failed:`, e.message)
        return false
    }
}

/** Fire-and-forget version for use inside request handlers */
const notify = (mail) => { sendMail(mail).catch(() => {}) }

const appUrl = (path = '') => `${(process.env.APP_URL || 'http://localhost:5173').replace(/\/+$/, '')}${path}`

module.exports = { sendMail, notify, appUrl }
