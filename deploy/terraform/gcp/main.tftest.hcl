# Runs without an account, against a made-up Google Cloud: terraform init && terraform test

mock_provider "google" {}

variables {
  project = "my-project"
  zone    = "europe-west3-a"
  name    = "cloud-1"
  script  = "README.md" # any file does here
  ssh_key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIH4jy8SSL8H3cvUvTOO4XxyE+Z6iiSFuER0QPa6ZrIAS test"
}

run "new_machine" {
  assert {
    condition     = google_compute_instance.main.metadata["user-data"] == file("README.md")
    error_message = "The machine does not get the script."
  }
  assert {
    condition     = issensitive(google_compute_instance.main.metadata["user-data"])
    error_message = "Terraform prints the script, with its join code."
  }
  assert {
    condition     = google_compute_instance.main.metadata["block-project-ssh-keys"] == "TRUE"
    error_message = "Every SSH key of the project can log in."
  }
  assert {
    condition     = length(google_compute_firewall.ssh) == 0
    error_message = "SSH is open without ssh_from."
  }
  assert {
    condition     = one(google_compute_instance.main.network_interface).network == google_compute_network.main.id
    error_message = "The machine is not on its own network."
  }
}

run "changed_script" {
  variables {
    script = "main.tf"
  }
  assert {
    condition     = google_compute_instance.main.metadata["user-data"] == file("README.md")
    error_message = "A changed script changes the machine."
  }
}

run "ssh_from" {
  variables {
    ssh_from = "203.0.113.7/32"
  }
  assert {
    condition = [
      for rule in google_compute_firewall.ssh :
      [one(rule.allow).protocol, one(one(rule.allow).ports), one(rule.source_ranges)]
    ] == [["tcp", "22", "203.0.113.7/32"]]
    error_message = "SSH is not open for ssh_from alone."
  }
}
