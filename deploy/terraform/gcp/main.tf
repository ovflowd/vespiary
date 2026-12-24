# One Ubuntu 24.04 machine on Google Cloud that becomes a Vespiary node on its first boot. The script of
# `vespiary nodes add --script` does that, so nothing here is about Vespiary. The guide: docs/deployment/cloud.md.

terraform {
  required_version = ">= 1.9"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.12"
    }
  }
}

variable "project" {
  type        = string
  description = "Id of the Google Cloud project the machine is created in."
}

variable "zone" {
  type        = string
  description = "Google Cloud zone, such as europe-west3-a."
}

variable "name" {
  type        = string
  description = "Name of the machine and of what belongs to it: lowercase letters, digits and hyphens."
}

variable "size" {
  type        = string
  default     = "e2-standard-4"
  description = "Machine type, x86-64. Plan about 2 GiB of memory for each job at once."
}

variable "disk_size" {
  type        = number
  default     = 64
  description = "Size of the disk in GB. It holds the repositories, the worktrees and the sign-ins."
}

variable "script" {
  type        = string
  description = "File that `vespiary nodes add --script` made. The machine runs it on its first boot."
}

variable "ssh_key" {
  type        = string
  description = "Your public SSH key, for the user ubuntu. The machine takes it on its first boot."
}

variable "ssh_from" {
  type        = string
  default     = null
  description = "IPv4 addresses that may open SSH, such as 203.0.113.7/32. Without it nothing can connect."
}

provider "google" {
  project = var.project
  zone    = var.zone
}

# Not the project's default network, which lets everybody open SSH.
resource "google_compute_network" "main" {
  name = var.name
}

resource "google_compute_firewall" "ssh" {
  count         = var.ssh_from == null ? 0 : 1
  name          = "${var.name}-ssh"
  network       = google_compute_network.main.id
  source_ranges = [var.ssh_from]
  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

resource "google_compute_instance" "main" {
  name                      = var.name
  machine_type              = var.size
  allow_stopping_for_update = true # for a new size
  boot_disk {
    initialize_params {
      image = "ubuntu-os-cloud/ubuntu-2404-lts-amd64"
      type  = "pd-balanced"
      size  = var.disk_size
    }
  }
  network_interface {
    network = google_compute_network.main.id
    access_config {} # a public address
  }
  metadata = {
    ssh-keys               = "ubuntu:${var.ssh_key}"
    block-project-ssh-keys = "TRUE"                      # else every SSH key of the project can log in
    user-data              = sensitive(file(var.script)) # else a plan prints the join code
  }
  lifecycle {
    # The key and the script are for the first boot, as on the other clouds.
    ignore_changes = [metadata]
  }
}

output "address" {
  description = "For ssh ubuntu@<address>, when ssh_from is set."
  value       = google_compute_instance.main.network_interface[0].access_config[0].nat_ip
}
