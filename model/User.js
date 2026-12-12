const Model = require("../core/model");
const UserSession = require("./UserSession");

class User extends Model {
    _table = "users"
    _columns = ['ID', 'email', 'username', 'password', 'first_name', 'last_name', 'role', 'date_created']
    _sessionClass = new UserSession()

    ID = ""
    email = ""
    username = ""
    password = ""
    first_name = ""
    last_name = ""
    role = ""

    async generateToken() {
        return await this._sessionClass.create( this.ID )
    }

    /**
     * User data that is safe to send to the client (never the password hash)
     */
    toPublic() {
        const { password, ...rest } = this.getData()
        return rest
    }
}

module.exports = User
