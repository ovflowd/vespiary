# One Ubuntu 24.04 machine on AWS that becomes a Vespiary node on its first boot. The script of
# `vespiary nodes add --script` does that, so nothing here is about Vespiary. The guide: docs/deployment/cloud.md.

terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75"
    }
  }
}

variable "zone" {
  type        = string
  description = "AWS availability zone, such as eu-central-1a."
}

variable "name" {
  type        = string
  description = "Name of the machine and of what belongs to it: lowercase letters, digits and hyphens."
}

variable "size" {
  type        = string
  default     = "m6i.xlarge"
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

provider "aws" {
  # The zone without its letter.
  region = regex("^[a-z-]+[0-9]+", var.zone)
  default_tags {
    tags = {
      Name = var.name
    }
  }
}

data "aws_ami" "ubuntu" {
  owners      = ["099720109477"] # Canonical
  most_recent = true
  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }
}

resource "aws_vpc" "main" {
  cidr_block = "10.0.0.0/24"
}

resource "aws_subnet" "main" {
  vpc_id            = aws_vpc.main.id
  cidr_block        = "10.0.0.0/24"
  availability_zone = var.zone
  # Not set on the machine: a stopped machine has no public address, and Terraform would replace it for that.
  map_public_ip_on_launch = true
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id
}

resource "aws_route" "internet" {
  route_table_id         = aws_vpc.main.main_route_table_id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.main.id
}

resource "aws_security_group" "main" {
  name   = var.name
  vpc_id = aws_vpc.main.id
}

resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.main.id
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# Not inside the group: there, the rule would stay when ssh_from is taken out again.
resource "aws_vpc_security_group_ingress_rule" "ssh" {
  count             = var.ssh_from == null ? 0 : 1
  security_group_id = aws_security_group.main.id
  ip_protocol       = "tcp"
  from_port         = 22
  to_port           = 22
  cidr_ipv4         = var.ssh_from
}

resource "aws_key_pair" "main" {
  key_name   = var.name
  public_key = var.ssh_key
}

resource "aws_instance" "main" {
  ami                    = data.aws_ami.ubuntu.id
  instance_type          = var.size
  subnet_id              = aws_subnet.main.id
  vpc_security_group_ids = [aws_security_group.main.id]
  key_name               = aws_key_pair.main.key_name
  user_data              = sensitive(file(var.script)) # else a plan prints the join code
  root_block_device {
    volume_type = "gp3"
    volume_size = var.disk_size
    encrypted   = true
  }
  lifecycle {
    # Each is for the first boot. A newer image would delete the machine, with its sign-ins, and make a new one.
    ignore_changes = [ami, user_data]
  }
  # The script needs the internet, and the gateway can go only after the machine.
  depends_on = [aws_route.internet, aws_vpc_security_group_egress_rule.all]
}

output "address" {
  description = "For ssh ubuntu@<address>, when ssh_from is set."
  value       = aws_instance.main.public_ip
}
