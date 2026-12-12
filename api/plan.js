const {verifyAuth} = require("../middleware/user")
const {resolveShop, requireShopRole} = require("../middleware/shop")
const {query} = require("../core/db")
const {rateLimit} = require("../middleware/rateLimit")
const {getPlans, getPlan, effectivePlan, usage} = require("../core/plans")
const {platformKey, contactEmail, startCheckout, checkSubscriptionPayment, loadPayment, PAYMENT_COLUMNS, toPayment} = require("../core/subscriptions")

const publicPlan = ({ sort, ...plan }) => plan

const planState = async (shop_id) => {
    const shop = (await query(`SELECT plan_code, plan_expires FROM shops WHERE ID = ?`, [shop_id]) || [])[0] || {}
    const plan = await effectivePlan(shop)
    const payments = (await query(`SELECT ${PAYMENT_COLUMNS} FROM subscription_payments WHERE shop_id = ? AND status IN ('paid', 'pending') ORDER BY date_created DESC LIMIT 12`, [shop_id]) || []).map(toPayment)
    return {
        plan: publicPlan(plan),
        assigned_plan: shop.plan_code,
        plan_expires: shop.plan_expires || null,
        expired: shop.plan_code !== plan.code,
        usage: await usage(shop_id),
        plans: (await getPlans()).map(publicPlan),
        can_pay_online: !!platformKey(),
        contact_email: contactEmail(),
        payments: payments.map(({ paymongo_session_id, user_id, ...p }) => p),
    }
}

module.exports = [
    {
        /** The shop's plan, usage against its limits, the plans on offer and recent plan payments */
        method: "get",
        path: "/shop/plan",
        callback: async (req, res) => {
            // A pending checkout is confirmed here too, e.g. when the owner comes back from PayMongo
            const pending = (await query(`SELECT ${PAYMENT_COLUMNS} FROM subscription_payments WHERE shop_id = ? AND status = 'pending' ORDER BY date_created DESC LIMIT 3`, [req.shop.ID]) || []).map(toPayment)
            for( const payment of pending ) await checkSubscriptionPayment(payment)
            res.json(await planState(req.shop.ID))
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner', 'manager')]
    },
    {
        /** Owner starts paying for a plan: { plan_code } → { checkout_url } */
        method: "post",
        path: "/shop/plan/checkout",
        callback: async (req, res) => {
            const plan = await getPlan(typeof req.body.plan_code === 'string' ? req.body.plan_code : '')
            if( !plan ) return res.status(400).json({message: "Choose a plan"})
            if( plan.price <= 0 ) return res.status(400).json({message: "That plan is free, there's nothing to pay"})
            try {
                const started = await startCheckout(req.shop, req.user, plan)
                res.json(started)
            } catch (e) {
                if( !e.userMessage ) throw e
                console.error('Plan checkout failed:', e.message)
                res.status(e.userMessage.startsWith('Online plan payments') ? 400 : 502).json({message: e.userMessage})
            }
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner'), rateLimit({ windowMs: 10 * 60 * 1000, max: 10, message: "Too many payment attempts. Please wait a few minutes." })]
    },
    {
        /** Confirm a plan payment right away (the owner just came back from PayMongo) */
        method: "post",
        path: "/shop/plan/payments/:id/check",
        callback: async (req, res) => {
            const payment = await loadPayment(`ID = ? AND shop_id = ?`, [req.params.id, req.shop.ID])
            if( !payment ) return res.status(404).json({message: "Payment not found"})
            const status = await checkSubscriptionPayment(payment, { force: true })
            res.json({ status, ...(await planState(req.shop.ID)) })
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner', 'manager'), rateLimit({ windowMs: 60 * 1000, max: 20 })]
    },
]
