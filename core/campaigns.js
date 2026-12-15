/**
 * Emails a shop sends to its customers. Only customers who asked for offers (marketing_opt_in) and have an email get them,
 * and every email carries an unsubscribe link. Sending runs in the background, one email after another.
 */
const {query} = require("./db")
const {sendMail, appUrl} = require("./mailer")

const MAX_RECIPIENTS = 1000
const WHO = ['all', 'inactive', 'tag', 'birthday', 'new', 'regulars']

/** audience { who, days?, tag? } → SQL for customers alias c: { where, params, label } or { error } */
const audienceWhere = (shop_id, audience) => {
    const a = audience && typeof audience === 'object' ? audience : { who: 'all' }
    if( !WHO.includes(a.who) ) return { error: "Choose who to email" }
    const where = ['c.shop_id = ?', 'c.marketing_opt_in = 1', 'c.email IS NOT NULL', "c.email <> ''"], params = [shop_id]
    let label = 'All customers who want offers'
    if( a.who === 'inactive' ) {
        const days = Number(a.days)
        if( ![30, 60, 90, 180].includes(days) ) return { error: "Choose 30, 60, 90 or 180 days" }
        where.push('c.last_seen < NOW() - INTERVAL ? DAY'); params.push(days)
        label = `Not seen in ${days} days`
    }
    if( a.who === 'tag' ) {
        const tag = typeof a.tag === 'string' ? a.tag.trim().slice(0, 30) : ''
        if( !tag ) return { error: "Choose a tag" }
        where.push(`CONCAT(', ', COALESCE(c.tags, ''), ',') LIKE ?`); params.push(`%, ${tag},%`)
        label = `Tagged ${tag}`
    }
    if( a.who === 'birthday' ) { where.push('MONTH(c.birthday) = MONTH(CURRENT_DATE())'); label = 'Birthdays this month' }
    if( a.who === 'new' ) { where.push('c.date_created >= NOW() - INTERVAL 30 DAY'); label = 'New in the last 30 days' }
    if( a.who === 'regulars' ) {
        where.push(`(SELECT COUNT(*) FROM transactions t WHERE t.shop_id = c.shop_id AND t.customer_id = c.ID) >= 5`)
        label = 'Regulars (5 or more visits)'
    }
    return { where: where.join(' AND '), params, label }
}

/** Saves the campaign and starts sending. Returns { recipients } or { error } */
const sendCampaign = async (req, { subject, body, audience }) => {
    const shop = (await query(`SELECT name, slug FROM shops WHERE ID = ?`, [req.shop.ID]) || [])[0]
    const people = await query(
        `SELECT c.ID, c.name, c.email, c.unsub_token FROM customers c WHERE ${audience.where} ORDER BY c.ID LIMIT ${MAX_RECIPIENTS}`,
        audience.params
    )
    if( !people ) return { error: "Could not load customers" }
    if( !people.length ) return { error: "No customers match. Only customers who said yes to offers and gave an email can be emailed." }
    const saved = await query(
        `INSERT INTO campaigns (shop_id, user_id, subject, body, audience, recipients) VALUES (?, ?, ?, ?, ?, ?)`,
        [req.shop.ID, req.user.ID, subject, body, audience.label.slice(0, 255), people.length]
    )
    const campaignId = saved && saved.insertId
    ;(async () => {
        let sent = 0
        for( const person of people ) {
            const firstName = String(person.name).split(' ')[0]
            const ok = await sendMail({
                to: person.email,
                subject: `${subject} — ${shop.name}`,
                heading: subject,
                lines: [
                    `Hi ${firstName},`,
                    ...body.split(/\n+/).map(l => l.trim()).filter(Boolean),
                    `— ${shop.name}`,
                    `You get these emails because you asked ${shop.name} for offers. Unsubscribe: ${appUrl(`/u/${person.unsub_token}`)}`,
                ],
                link: { url: appUrl(`/s/${shop.slug}`), label: `Order from ${shop.name}` },
            })
            if( ok ) sent++
            if( sent % 10 === 0 ) await query(`UPDATE campaigns SET sent = ? WHERE ID = ?`, [sent, campaignId])
        }
        await query(`UPDATE campaigns SET sent = ?, status = 'sent' WHERE ID = ?`, [sent, campaignId])
    })().catch(e => {
        console.error(`Campaign ${campaignId} stopped:`, e.message)
        query(`UPDATE campaigns SET status = 'stopped' WHERE ID = ?`, [campaignId]).catch(() => {})
    })
    return { recipients: people.length }
}

module.exports = { audienceWhere, sendCampaign, MAX_RECIPIENTS }
