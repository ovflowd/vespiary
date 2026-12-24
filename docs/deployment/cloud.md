# Cloud machines

Make a new virtual machine a node of the Vespiary you already run. `vespiary nodes add --script`
prints one script that a fresh Ubuntu 24.04 machine runs on its first boot, in any cloud, or that you
run on it yourself. The machine then installs Vespiary, joins and runs jobs, with no step by hand
but the sign-in to your providers.

## Before you start

The machine must be able to open your primary at an `https://` address. Set it as
`instance.publicUrl` or give it with `--join-url`. The machine itself needs no open port: it
[connects out](../cluster.md#the-tunnel). Without such an address, as for a primary at home behind a
router, the script sets the machine up but cannot join it, and
[you finish that over SSH](#a-primary-without-an-address).

This machine gets the Git login of each project it works on. Until nodes work without one, use a
[GitHub App](../cli.md#git) for projects that run on other machines.

## Print the script

On the primary, or wherever you use the CLI as an admin:

```sh
vespiary nodes add cloud-1 --join-url https://vespiary.example.com --script > cloud-1.sh
```

Print one for each machine. The script holds a code that lets one machine join, once, within 24
hours, so keep the file private until your machine shows on the Nodes page. After that the code opens
nothing, and copies of the script in Terraform's state or a cloud's console do no harm.
`--capabilities` and `--ttl` work [as without `--script`](../cluster.md#satellites).

## Give it to a machine

Clouds call it user data or custom data. The script is about 6 KB; AWS takes up to 16.

| Cloud        | Where the script goes                                                                                                                                      |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AWS          | `aws ec2 run-instances ... --user-data file://cloud-1.sh`                                                                                                  |
| Azure        | `az vm create ... --image Ubuntu2404 --custom-data cloud-1.sh`                                                                                             |
| Google Cloud | `gcloud compute instances create ... --metadata-from-file user-data=cloud-1.sh`, with an Ubuntu 24.04 image. Not as `startup-script`: that runs every boot |
| Others       | The user data field, if the image runs cloud-init                                                                                                          |

**None of these clouds has been tried yet.** The commands follow their documentation. What is tried
is the script itself, on Ubuntu's own cloud image for x86-64 in a virtual machine. ARM machines
should work too, and have not been tried.

For a new machine that already runs, send the script over SSH:

```sh
ssh ubuntu@<address> sudo sh < cloud-1.sh
```

Give the machine no cloud identity (an instance role on AWS, a managed identity on Azure, a service
account on Google Cloud). The script keeps Vespiary's users and their containers from the cloud's
metadata address ([cloud metadata](../security.md#cloud-metadata)), but not other users of the machine.

## With Terraform

[`deploy/terraform`](../../deploy/terraform) has a small template for
[Azure](../../deploy/terraform/azure), one for [AWS](../../deploy/terraform/aws) and one for
[Google Cloud](../../deploy/terraform/gcp). Each makes one machine that runs the script on its first
boot, in a network of its own and with no cloud identity. Nothing can connect to it unless you open
SSH with `ssh_from`.

**The templates for Azure, AWS and Google Cloud have not been tested on a real account.** Their
tests run against made-up clouds, which shows that the Terraform providers take the templates, not
that a machine starts and joins. Read what Terraform is going to do before you say yes to it.

With Terraform 1.9 or later, print the script into the folder of your cloud:

```sh
git clone https://github.com/ovflowd/vespiary.git
cd vespiary/deploy/terraform/azure
vespiary nodes add cloud-1 --join-url https://vespiary.example.com --script > cloud-1.sh
```

Write a file `terraform.tfvars` there:

```hcl
name     = "cloud-1"
script   = "cloud-1.sh"
ssh_key  = "ssh-ed25519 AAAA... you@laptop" # your public key
ssh_from = "203.0.113.7/32"                 # your address

subscription_id = "<subscription-id>"
region          = "westeurope"
```

The last two lines are for Azure. The others differ in them, and in how you sign in:

| Cloud        | Sign in with                            | Say where                                             | `size`, unless you set it |
| ------------ | --------------------------------------- | ----------------------------------------------------- | ------------------------- |
| Azure        | `az login`                              | `subscription_id` and `region`                        | `Standard_D4s_v5`         |
| AWS          | `aws configure`                         | `zone = "eu-central-1a"`                              | `m6i.xlarge`              |
| Google Cloud | `gcloud auth application-default login` | `project = "<project-id>"`, `zone = "europe-west3-a"` | `e2-standard-4`           |

In a new Google Cloud project, turn on the Compute Engine API first, in the console or with
`gcloud services enable compute.googleapis.com --project <project-id>`.

Each of these sizes has 4 CPUs and 16 GB of memory. The disk has 64 GB, or your `disk_size`. Then make
the machine. When it shows on the Nodes page, [sign in to your providers](#sign-in-to-your-providers)
on it:

```sh
terraform init
terraform apply
ssh "ubuntu@$(terraform output -raw address)"
```

To close SSH after that, take `ssh_from` out of the file and run `terraform apply` again, unless your
primary [connects to the machine over SSH](#a-primary-without-an-address).

- **Changes.** The machine takes `script` and `ssh_key` on its first boot only, and a later change to
  them does not reach it. Run a new script over SSH, as above.
- **Files to keep.** `terraform apply` and `terraform destroy` find the machine through
  `terraform.tfstate` and still read `cloud-1.sh`, so keep both.
- **More machines.** Make a new folder for each, and copy only `main.tf` and `.terraform.lock.hcl`
  into it. With a copied `terraform.tfstate`, Terraform would delete the first machine to make the
  second.
- **Stopped machines.** AWS and Google Cloud give a machine another address when it starts again.
  `terraform apply -refresh-only` finds it.

## What the script does

1. Installs git, tmux, bubblewrap and the other packages Vespiary needs with apt, Node.js from
   nodejs.org, and the release of Vespiary that has your primary's version. Both downloads are
   checked against their published checksums.
2. Creates the users `vespiary`, for the daemon, and `vespiary-agent`, for the jobs, both without
   `sudo`. Jobs cannot read the node's token or its account folders. A job does get a copy of the
   sign-in it runs with ([security.md](../security.md#agent-user)).
3. Installs the [update helper](../updates.md#system-packages), so that you can update the machine
   from the primary.
4. Joins your primary and starts Vespiary as a system service. The data is in `/var/lib/vespiary`.

If your primary runs code that is not released, the machine still gets the release with the same
version number, and the Nodes page shows **Other build** for it. If that release is 0.3 or older, the
script stops before it joins: such a release would keep the code as the node's token.

## A primary without an address

If the machine cannot open your primary, the primary can
[connect to the machine](../cluster.md#a-primary-that-its-nodes-cannot-open). Keep SSH open for the
address your primary connects from as long as the machine is a node, such as with `ssh_from` in the
Terraform templates.

Print the script on the primary without `--join-url`, and give it to the machine as above. It installs
everything, then stops at the join and says so. Finish where you use the CLI:

```sh
vespiary nodes add cloud-1 --ssh ubuntu@<address>
```

This joins the machine as the script would have, with its two users, and needs `sudo` without a password
there, which cloud images have. The code in the script stays unused and ends after 24 hours. Run the
same command again when the machine has a new address.

## Sign in to your providers

A new node has no agent CLI and no account. On the machine:

```sh
sudo -iu vespiary vespiary install agents claude,codex
sudo -iu vespiary vespiary accounts add claude --cli-login --login
sudo -iu vespiary vespiary accounts add codex --cli-login --login
sudo systemctl restart vespiary
```

Without the restart, it takes the node up to ten minutes to notice a new agent CLI. The sign-ins stay
on the machine's disk. So keep such a machine and stop it when you don't need it, rather than making a
new one each time.

## Update and remove it

[Cluster update](../updates.md#cluster-update) updates the machine like your other nodes, and undoes
the update if `vespiary doctor` finds an error there. One such error is a missing agent CLI: the node
needs the one of its own `swarm.provider` setting, which is Codex unless you change it on the node.
With only Claude, run this on the machine first:

```sh
sudo -iu vespiary vespiary config set swarm.provider claude
```

A node whose update failed for such an error stays drained. When the error is gone, let it take jobs
again with `vespiary nodes undrain <node-id>` on the primary.

To remove the machine, drain it, wait for its jobs, remove the node, and then delete the machine in
your cloud, or with `terraform destroy`:

```sh
vespiary nodes drain <node-id>
vespiary nodes rm <node-id>
```

## When it does not join

What the script printed on the first boot is in `/var/log/cloud-init-output.log`, and what the daemon
says is in `journalctl -u vespiary`. The script stops at the first thing that fails, such as a primary
that does not answer. Fix that and run the script again:

```sh
sudo sh /var/lib/cloud/instance/scripts/part-001
```

After 24 hours, or when another machine used the code, print a new script for the same name and run
that one.

The script changes nothing on a machine that already runs Vespiary as a system service, such as a node
it made, or that has another Vespiary in `/var/lib/vespiary`. It does not look elsewhere, such as in a
home folder, so use a machine without Vespiary.

A machine that has the service but must join again, because you removed the node or another machine
with the same script joined first, takes the plain command. If the node still shows on the Nodes page,
remove it there first. Then print the command on the primary:

```sh
vespiary nodes add cloud-1 --join-url https://vespiary.example.com
```

On the machine, run it as `vespiary` and restart:

```sh
sudo -iu vespiary                 # run the command in this shell, then exit
sudo systemctl restart vespiary
```
