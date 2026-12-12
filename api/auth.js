const User = require("../model/User");
const {cryptPassword, comparePassword} = require("../core/helper");
const {verifyAuth} = require("../middleware/user");
const {rateLimit} = require("../middleware/rateLimit");
const crypto = require("crypto");
const {query, withTransaction} = require("../core/db");
const {sendMail, appUrl} = require("../core/mailer");

const RESET_TTL_MS = 60 * 60 * 1000
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex')

const FIFTEEN_MINUTES = 15 * 60 * 1000

// Used when the username doesn't exist, so the response time doesn't reveal which usernames are real
const DUMMY_HASH = require("bcrypt").hashSync("not-a-real-password", 10)

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0

module.exports = [
    {
        method: "post",
        path: "/auth/login",
        callback: async (req, res) => {
            const { username, password } = req.body || {}
            const invalid = () => res.status(401).json({severity: 'error', message: "Invalid username or password"})

            if( !isNonEmptyString(username) || !isNonEmptyString(password) ) return invalid()

            const data = await new User().get({ username })

            const passAccepted = await comparePassword(password, data ? data.password : DUMMY_HASH)

            if( !data || !passAccepted ) return invalid()
            // Only said after a correct password, so it doesn't reveal anything to strangers
            if( data.suspended_at ) return res.status(403).json({severity: 'error', code: 'account_suspended', message: "This account has been suspended. Contact support if you think this is a mistake."})

            const user = new User()
            user.loadModel(data)
            const session = await user.generateToken()

            if( !session ) return res.status(500).json({severity: 'error', message: "Could not start a session"})
            query(`UPDATE users SET last_login = CURRENT_TIMESTAMP() WHERE ID = ?`, [data.ID]).catch(() => {})

            return res.json({ severity: 'success', message: "Login successful", user: { ...user.toPublic(), session } })
        },
        middlewares: [rateLimit({ windowMs: FIFTEEN_MINUTES, max: 10, message: "Too many login attempts, please try again in 15 minutes." })]
    },
    {
        method: "post",
        path: "/auth/register",
        callback: async (req, res) => {
            const body = req.body || {}
            const fields = ['email', 'username', 'first_name', 'last_name']

            for ( let field of [...fields, 'password'] ) {
                if( !isNonEmptyString(body[field]) )
                    return res.status(400).json({severity: 'error', message: `${field.replace('_', ' ')} is required`})
            }

            if( body.password.length < 8 )
                return res.status(400).json({severity: 'error', message: "Password must be at least 8 characters"})

            if( body.password !== body.password_confirm )
                return res.status(400).json({severity: 'error', message: "Password doesn't match"})

            // Only these fields come from the request. role/ID are never accepted from the client.
            const user = new User()
            for ( let field of fields ) user[field] = body[field].trim()
            user.password = await cryptPassword( body.password )

            const result = await user.save()

            if( !result )
                return res.status(400).json({severity: 'error', message: "Could not create the account. The username or email may already be in use."})

            return res.status(200).json({ severity: 'success', message: "Account successfully created" })
        },
        middlewares: [rateLimit({ windowMs: FIFTEEN_MINUTES, max: 10, message: "Too many sign-up attempts, please try again later." })]
    },
    {
        method: "get",
        path: "/auth/verify",
        callback: async (req, res) => {
            res.json([req.user])
        },
        middlewares: [verifyAuth]
    },
    {
        /**
         * Emails a one-hour reset link. Always answers the same way so it can't reveal which accounts exist.
         */
        method: "post",
        path: "/auth/forgot-password",
        callback: async (req, res) => {
            const login = typeof (req.body || {}).login === 'string' ? req.body.login.trim() : ''
            const done = () => res.json({ severity: 'success', message: "If that account exists, we've sent a reset link to its email." })
            if( !login || login.length > 100 ) return res.status(400).json({ severity: 'error', message: "Enter your username or email" })

            const user = (await query(`SELECT ID, email, first_name FROM users WHERE username = ? OR email = ? LIMIT 1`, [login, login]) || [])[0]
            if( !user || !user.email ) return done()

            const token = crypto.randomBytes(32).toString('hex')
            // Only the newest link works
            await query(`UPDATE password_resets SET used = 1 WHERE user_id = ? AND used = 0`, [user.ID])
            const saved = await query(`INSERT INTO password_resets (user_id, token_hash, expires) VALUES (?, ?, ?)`, [user.ID, hashToken(token), Date.now() + RESET_TTL_MS])
            if( !saved ) return res.status(500).json({ severity: 'error', message: "Could not start the reset. Please try again." })

            sendMail({
                to: user.email,
                subject: "Reset your Connect My Service POS password",
                heading: `Hi ${user.first_name || 'there'},`,
                lines: ["Someone asked to reset the password for your Connect My Service POS account. The link works for one hour.", "If it wasn't you, ignore this email; your password stays the same."],
                link: { url: appUrl(`/auth/reset-password?token=${token}`), label: 'Choose a new password' },
            }).catch(() => {}) // not awaited, so response time doesn't reveal whether the account exists
            done()
        },
        middlewares: [rateLimit({ windowMs: FIFTEEN_MINUTES, max: 5, message: "Too many reset requests. Please try again in 15 minutes." })]
    },
    {
        method: "post",
        path: "/auth/reset-password",
        callback: async (req, res) => {
            const { token, password, password_confirm } = req.body || {}
            const invalid = () => res.status(400).json({ severity: 'error', message: "This reset link is invalid or has expired. Request a new one." })
            if( typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) ) return invalid()
            if( typeof password !== 'string' || password.length < 8 )
                return res.status(400).json({ severity: 'error', message: "Password must be at least 8 characters" })
            if( password.length > 200 ) return res.status(400).json({ severity: 'error', message: "Password is too long" })
            if( password !== password_confirm ) return res.status(400).json({ severity: 'error', message: "Password doesn't match" })

            const hash = await cryptPassword(password)
            const ok = await withTransaction(async (q) => {
                const reset = (await q(`SELECT ID, user_id FROM password_resets WHERE token_hash = ? AND used = 0 AND expires > ? FOR UPDATE`, [hashToken(token), Date.now()]))[0]
                if( !reset ) return false
                await q(`UPDATE password_resets SET used = 1 WHERE ID = ?`, [reset.ID])
                await q(`UPDATE users SET password = ? WHERE ID = ?`, [hash, reset.user_id])
                // Sign out every device that used the old password
                await q(`DELETE FROM user_sessions WHERE user_id = ?`, [reset.user_id])
                return true
            })
            if( !ok ) return invalid()
            res.json({ severity: 'success', message: "Password changed. Sign in with your new password." })
        },
        middlewares: [rateLimit({ windowMs: FIFTEEN_MINUTES, max: 10, message: "Too many attempts, please try again in 15 minutes." })]
    }
]
