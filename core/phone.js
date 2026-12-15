/**
 * One key per mobile number, however it was typed: 0917 123 4567, +63 917-123-4567 and 9171234567 are the same customer.
 * Philippine mobile numbers become 09XXXXXXXXX; anything else keeps its digits. Returns '' when there are too few digits.
 */
const phoneKey = (phone) => {
    let digits = String(phone || '').replace(/\D/g, '')
    if( digits.length === 12 && digits.startsWith('63') ) digits = `0${digits.slice(2)}`
    else if( digits.length === 10 && digits.startsWith('9') ) digits = `0${digits}`
    return digits.length >= 7 ? digits.slice(0, 20) : ''
}

module.exports = { phoneKey }
