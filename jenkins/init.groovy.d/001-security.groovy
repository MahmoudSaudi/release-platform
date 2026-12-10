import hudson.security.FullControlOnceLoggedInAuthorizationStrategy
import hudson.security.HudsonPrivateSecurityRealm
import jenkins.model.Jenkins

// Local-only controller. It is bound to 127.0.0.1 by compose and holds no
// production secrets; the password is an operator convenience, not a trust
// boundary. Phase 6 owns real secret management.
def instance = Jenkins.get()
if (!(instance.getSecurityRealm() instanceof HudsonPrivateSecurityRealm)) {
  def realm = new HudsonPrivateSecurityRealm(false)
  def password = System.getenv('JENKINS_ADMIN_PASSWORD') ?: 'parity-local-only'
  realm.createAccount('admin', password)
  instance.setSecurityRealm(realm)

  def strategy = new FullControlOnceLoggedInAuthorizationStrategy()
  strategy.setAllowAnonymousRead(false)
  instance.setAuthorizationStrategy(strategy)
  instance.save()
}
