# Perplexity authentication

Set up the Perplexity provider with an API project key. Vespiary runs Perplexity models through
OpenCode. Install OpenCode on each node that will run jobs. Perplexity offers no sign-in for other
apps, so Vespiary needs a key.

Perplexity is off on a new installation until you turn it on in **Settings → Providers →
Perplexity**. The dashboard's setup wizard lists it only after that.
`vespiary init --orchestrator perplexity:<model>` or `--swarm perplexity:<model>`, a role or project
in a [seed](configuration.md#seed), and the Coder templates turn it on when they choose it. An
upgrade from 0.3.0-rc.5 or earlier keeps it on if an account, a role or a job uses it, and turns it
off otherwise.

## Create and test a key

1. In **Integrations → Add integration → Perplexity**, select **Create key** to open the
   [API Console's project keys page](https://console.perplexity.ai/project/keys).
2. Select or create a project. Ask a project admin to create a dedicated Vespiary key if you lack
   key-management access. Copy the key when it appears and paste it into the masked **API key**
   field under **Add Perplexity**. Vespiary encrypts the saved key and shows only a fingerprint in
   the accounts table. See [API Key Management](https://docs.perplexity.ai/docs/admin/api-key-management).
3. Use **Test** on the saved integration card. Vespiary calls Perplexity's authenticated
   [Agent API model list](https://docs.perplexity.ai/api-reference/models-get) without generating a
   response. Check the project's credits and model access separately if a job fails.
4. Enable Perplexity in **Settings → Providers → Perplexity**.

Perplexity charges jobs to the key's API project. API credits are billed separately from Pro and
Max subscriptions. Agent API jobs require purchased credits. A project admin can manage credits in
the [API Console's billing page](https://console.perplexity.ai/project/billing). See
[Projects & Billing](https://docs.perplexity.ai/docs/getting-started/projects).

For CLI setup, enter the key at the hidden prompt and review the service terms when prompted.
The following commands use the default account label.

```sh
vespiary accounts add perplexity --api-key -
vespiary accounts test perplexity/default
vespiary config set providers.perplexity.enabled true
```

To retire a key, remove the Vespiary account and revoke the key in the
[API Console](https://console.perplexity.ai/project/keys).

## On satellites

A [satellite](cluster.md) has its own accounts and its own provider settings, so turn Perplexity on
there too. Run this on the satellite after you add its key:

```sh
vespiary config set providers.perplexity.enabled true
```

A satellite that joins with `vespiary init --join … --account perplexity=env:PERPLEXITY_API_KEY`
turns it on by itself. Until it is on, a job that needs that node stays queued, and `vespiary jobs
show` and the job's page say "Perplexity is disabled on" that node.

## Where the key goes

Vespiary [hides the key](security.md#keys-in-the-output-of-an-agent) in what an agent prints. Keep
keys out of prompts, repository files and setup commands. A
[review](providers.md) hands the key to the reviewer's OpenCode only: the project's setup command does
not get it, and OpenCode settings in the reviewed commit do not apply.
