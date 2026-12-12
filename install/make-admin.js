/**
 * Gives an existing account access to the platform admin dashboard (/admin), or takes it away.
 *
 * Usage (from the server folder):
 *   node install/make-admin.js <username>            grant
 *   node install/make-admin.js <username> --remove   revoke
 */
require('dotenv').config()

const mysql = require('mysql2/promise')

const main = async () => {
    const [username, flag] = process.argv.slice(2)
    if( !username ) throw new Error('Usage: node install/make-admin.js <username> [--remove]')
    const remove = flag === '--remove'

    const db = await mysql.createConnection({
        host: process.env.DB_HOST,
        user: process.env.DB_USER,
        password: process.env.DB_PASS,
        database: process.env.DB_NAME,
    })
    const [result] = await db.query(`UPDATE users SET role = ? WHERE username = ?`, [remove ? 'customer' : 'admin', username])
    if( !result.affectedRows ) throw new Error(`No account with username "${username}"`)
    // Sign the account out so the change applies on the next sign-in everywhere
    await db.query(`DELETE user_sessions FROM user_sessions INNER JOIN users ON users.ID = user_sessions.user_id WHERE users.username = ?`, [username])
    await db.query(`INSERT INTO admin_log (admin_id, action, entity, entity_id, summary) SELECT NULL, ?, 'user', ID, ? FROM users WHERE username = ?`,
        [remove ? 'admin.revoked' : 'admin.granted', `${remove ? 'Removed admin access from' : 'Gave admin access to'} ${username} (command line)`, username])
    await db.end()
    console.log(remove ? `${username} is no longer a platform admin.` : `${username} is now a platform admin. Sign in again and open /admin.`)
}

main().catch(e => {
    console.error(e.message)
    process.exit(1)
})
