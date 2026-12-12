/**
 * PayMongo Checkout Sessions (https://docs.paymongo.com/reference/create-a-checkout).
 * Each shop uses its own secret key, so money goes straight to the shop's PayMongo account.
 * Keys are stored encrypted (AES-256-GCM) with APP_SECRET from .env.
 */
const crypto = require("crypto")

const API = () => (process.env.PAYMONGO_API_URL || 'https://api.paymongo.com/v1').replace(/\/+$/, '')
const METHODS = () => (process.env.PAYMONGO_METHODS || 'gcash,paymaya,card').split(',').map(m => m.trim()).filter(Boolean)
const KEY_PATTERN = /^sk_(test|live)_[A-Za-z0-9]{10,100}$/

const encryptionKey = () => {
    const secret = process.env.APP_SECRET
    if( !secret || secret.length < 16 ) return null
    return crypto.createHash('sha256').update(secret).digest()
}

const encrypt = (plain) => {
    const key = encryptionKey()
    if( !key ) throw new Error('APP_SECRET is not set')
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
    return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join(':')
}

const decrypt = (stored) => {
    const key = encryptionKey()
    if( !key || !stored ) return null
    try {
        const [version, iv, tag, data] = stored.split(':')
        if( version !== 'v1' ) return null
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'))
        decipher.setAuthTag(Buffer.from(tag, 'base64'))
        return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8')
    } catch (e) {
        return null
    }
}

class PaymongoError extends Error {}

const call = async (secretKey, method, path, body) => {
    let response
    try {
        response = await fetch(`${API()}${path}`, {
            method,
            headers: {
                Authorization: `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`,
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(15000),
        })
    } catch (e) {
        throw new PaymongoError(`PayMongo could not be reached: ${e.message}`)
    }
    const json = await response.json().catch(() => ({}))
    if( !response.ok ) {
        const detail = json.errors && json.errors[0] ? json.errors[0].detail : `HTTP ${response.status}`
        const error = new PaymongoError(`PayMongo: ${detail}`)
        error.status = response.status
        throw error
    }
    return json
}

/**
 * lines: [{ name, amount (pesos), quantity }]. Returns { id, checkout_url }.
 */
const createCheckout = async (secretKey, { lines, description, reference, successUrl, cancelUrl, customer = {} }) => {
    const billing = {}
    if( customer.name ) billing.name = customer.name
    if( customer.email ) billing.email = customer.email
    if( customer.phone ) billing.phone = customer.phone
    const json = await call(secretKey, 'POST', '/checkout_sessions', {
        data: {
            attributes: {
                line_items: lines.map(l => ({
                    name: String(l.name).slice(0, 255),
                    amount: Math.round(Number(l.amount) * 100), // centavos
                    currency: 'PHP',
                    quantity: l.quantity,
                })),
                payment_method_types: METHODS(),
                description: String(description).slice(0, 255),
                reference_number: reference,
                success_url: successUrl,
                cancel_url: cancelUrl,
                send_email_receipt: !!customer.email,
                show_description: true,
                show_line_items: true,
                ...(Object.keys(billing).length ? { billing } : {}),
                metadata: { reference },
            }
        }
    })
    const data = json.data || {}
    if( !data.id || !data.attributes || !data.attributes.checkout_url ) throw new PaymongoError('PayMongo returned an unexpected response')
    return { id: data.id, checkout_url: data.attributes.checkout_url }
}

/** Returns { paid, status, checkout_url } from PayMongo itself (never trust the browser or a webhook body) */
const retrieveCheckout = async (secretKey, id) => {
    if( !/^cs_[A-Za-z0-9]+$/.test(id) ) throw new PaymongoError('Invalid checkout session id')
    const json = await call(secretKey, 'GET', `/checkout_sessions/${id}`)
    const a = (json.data && json.data.attributes) || {}
    const payments = Array.isArray(a.payments) ? a.payments : []
    const paid = payments.some(p => p && p.attributes && p.attributes.status === 'paid')
        || !!(a.payment_intent && a.payment_intent.attributes && a.payment_intent.attributes.status === 'succeeded')
    return { paid, status: a.status, checkout_url: a.checkout_url }
}

const expireCheckout = async (secretKey, id) => {
    try {
        await call(secretKey, 'POST', `/checkout_sessions/${id}/expire`)
        return true
    } catch (e) {
        return false
    }
}

module.exports = { KEY_PATTERN, encrypt, decrypt, encryptionKey, createCheckout, retrieveCheckout, expireCheckout, PaymongoError }
