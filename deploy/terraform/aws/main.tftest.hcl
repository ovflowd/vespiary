# Runs without an account, against a made-up AWS: terraform init && terraform test

mock_provider "aws" {
  mock_data "aws_ami" {
    defaults = {
      id = "ami-1"
    }
  }
}

variables {
  zone    = "eu-central-1a"
  name    = "cloud-1"
  script  = "README.md" # any file does here
  ssh_key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIH4jy8SSL8H3cvUvTOO4XxyE+Z6iiSFuER0QPa6ZrIAS test"
}

run "new_machine" {
  assert {
    condition     = aws_instance.main.user_data == file("README.md")
    error_message = "The machine does not get the script."
  }
  assert {
    condition     = issensitive(aws_instance.main.user_data)
    error_message = "Terraform prints the script, with its join code."
  }
  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.ssh) + length(aws_security_group.main.ingress) == 0
    error_message = "SSH is open without ssh_from."
  }
  assert {
    condition     = aws_instance.main.vpc_security_group_ids == toset([aws_security_group.main.id]) && aws_subnet.main.map_public_ip_on_launch
    error_message = "The machine is not in the security group, or has no public address."
  }
}

run "changed_script" {
  variables {
    script = "main.tf"
  }
  # A newer Ubuntu image comes out every few weeks.
  override_data {
    target = data.aws_ami.ubuntu
    values = {
      id = "ami-2"
    }
  }
  assert {
    condition     = aws_instance.main.user_data == file("README.md")
    error_message = "A changed script restarts the machine."
  }
  assert {
    condition     = aws_instance.main.ami == "ami-1"
    error_message = "A newer Ubuntu image makes a new machine."
  }
}

run "ssh_from" {
  variables {
    ssh_from = "203.0.113.7/32"
  }
  assert {
    condition = [
      for rule in aws_vpc_security_group_ingress_rule.ssh :
      [rule.ip_protocol, rule.from_port, rule.to_port, rule.cidr_ipv4]
    ] == [["tcp", 22, 22, "203.0.113.7/32"]]
    error_message = "SSH is not open for ssh_from alone."
  }
}
