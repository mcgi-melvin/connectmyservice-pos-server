const UserSession = require("../model/UserSession");

const getBearerToken = (req) => {
    const match = (req.get("Authorization") || "").match(/^Bearer\s+([A-Za-z0-9]+)$/)
    return match ? match[1] : null
}

const verifyAuth = async (req, res, next) => {
    if( !req.get("Authorization") ) return res.status(401).json({message: "Not authorized"})

    const token = getBearerToken(req)

    if( !token ) return res.status(403).json({message: "No token provided"})

    const result = await new UserSession().getUser( token )

    if( !result || !result.length ) return res.status(403).json({message: "Session Expired"})

    // Suspended accounts lose access at once, even with a session that hasn't expired
    if( result[0].suspended_at ) return res.status(403).json({code: 'account_suspended', message: "This account has been suspended. Contact support if you think this is a mistake."})

    // Per-request user (never a shared global: concurrent requests would mix up identities)
    const { suspended_at, ...user } = result[0]
    req.user = user

    next()
}

const requireRole = (...roles) => (req, res, next) => {
    if( !req.user || !roles.includes(req.user.role) )
        return res.status(403).json({message: "You are not authorized for this action"})
    next()
}

module.exports = { verifyAuth, requireRole, getBearerToken }
