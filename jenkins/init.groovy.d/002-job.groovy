import hudson.model.ParametersDefinitionProperty
import hudson.model.StringParameterDefinition
import jenkins.model.Jenkins
import org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition
import org.jenkinsci.plugins.workflow.job.WorkflowJob

// The controller seeds one job. The job definition is deliberately a loader:
// the actual pipeline lives in jenkins/Jenkinsfile inside the mounted repo, so
// a change to the gate is reviewed in git and takes effect on the next build
// without re-seeding or restarting Jenkins.
def instance = Jenkins.get()
def name = 'release-platform-parity'
def job = instance.getItem(name) as WorkflowJob
if (job == null) {
  job = instance.createProject(WorkflowJob, name)
}

job.definition = new CpsFlowDefinition("node { load '/workspace/jenkins/Jenkinsfile' }", true)
job.removeProperty(ParametersDefinitionProperty.class)
job.addProperty(new ParametersDefinitionProperty([
  new StringParameterDefinition('REPO', 'ghcr.io/mahmoudsaudi/release-platform', 'registry prefix for the three images'),
  new StringParameterDefinition('TAG', '', 'sha-<short> of the release under test'),
  new StringParameterDefinition('GATE_MODE', 'shadow', 'shadow reports, enforce blocks'),
  new StringParameterDefinition('EXPECTED_VERSION', '', 'version baked into the artifact'),
  new StringParameterDefinition('EXPECTED_COMMIT', '', 'full commit baked into the artifact'),
  new StringParameterDefinition('EXPECTED_DIGEST_API', '', 'negative-test override'),
  new StringParameterDefinition('REQUIRE_DEPLOYED', 'false', 'fail when values-local lags'),
  new StringParameterDefinition('RELEASE_FILE', 'docs/evidence/actions-release-v0.3.3.json', 'Actions attestation to compare against'),
]))
job.setDescription('Verifies a published artifact by digest. The same script runs in GitHub Actions. See docs/JENKINS.md.')
job.save()
