packer {
  required_version = ">= 1.10.0"
  required_plugins {
    amazon = {
      version = ">= 1.3.2"
      source  = "github.com/hashicorp/amazon"
    }
  }
}

variable "aws_region" {
  type        = string
  default     = "us-east-2"
  description = "Target AWS region for the golden AMI"
}

variable "aws_profile" {
  type        = string
  default     = "exorig"
  description = "AWS CLI profile used to build the image"
}

variable "instance_type" {
  type        = string
  default     = "c7i.large"
  description = "Non-burstable instance type for building the Linux headless AMI"
}

variable "vpc_id" {
  type        = string
  default     = ""
  description = "Target VPC ID for the Packer builder instance"
}

variable "subnet_id" {
  type        = string
  default     = ""
  description = "Target Subnet ID for the Packer builder instance"
}

variable "kms_key_id" {
  type        = string
  default     = ""
  description = "Optional KMS Key ARN/ID for encrypting the resulting AMI snapshot"
}

variable "sidecar_download_url" {
  type        = string
  default     = ""
  description = "Optional HTTPS URL for pre-baking the exorig-sidecar Linux binary"
}

locals {
  timestamp = regex_replace(timestamp(), "[- TZ:]", "")
  ami_name  = "exorig-l1-linux-headless-${local.timestamp}"
}

source "amazon-ebs" "linux_headless" {
  region                      = var.aws_region
  profile                     = var.aws_profile
  instance_type               = var.instance_type
  vpc_id                      = var.vpc_id != "" ? var.vpc_id : null
  subnet_id                   = var.subnet_id != "" ? var.subnet_id : null
  ami_name                    = local.ami_name
  ami_description             = "ExoRig L1 Linux headless workstation (Docker, SSM Agent, NVMe scratch, exorig-sidecar)"
  encrypt_boot                = true
  kms_key_id                  = var.kms_key_id != "" ? var.kms_key_id : null
  imds_support                = "v2.0"
  associate_public_ip_address = true

  source_ami_filter {
    filters = {
      name                = "al2023-ami-2023.*-x86_64"
      root-device-type    = "ebs"
      virtualization-type = "hvm"
    }
    most_recent = true
    owners      = ["amazon"]
  }

  launch_block_device_mappings {
    device_name           = "/dev/xvda"
    volume_size           = 50
    volume_type           = "gp3"
    encrypted             = true
    delete_on_termination = true
  }

  ssh_username = "ec2-user"

  tags = {
    Name        = local.ami_name
    Project     = "exorig"
    Layer       = "L1"
    OsFamily    = "linux"
    DisplayMode = "headless"
    ManagedBy   = "packer"
  }

  run_tags = {
    Name      = "packer-builder-linux-headless"
    Project   = "exorig"
    Layer     = "L1"
    Role      = "image-builder"
    ManagedBy = "packer"
  }
}

build {
  name    = "exorig-linux-headless"
  sources = ["source.amazon-ebs.linux_headless"]

  provisioner "shell" {
    execute_command = "sudo -E bash '{{.Path}}'"
    script          = "${path.root}/scripts/linux/install-base.sh"
  }

  provisioner "file" {
    source      = "${path.root}/scripts/linux/init-nvme-scratch.sh"
    destination = "/tmp/exorig-init-nvme.sh"
  }

  provisioner "shell" {
    execute_command = "sudo -E bash '{{.Path}}'"
    script          = "${path.root}/scripts/linux/install-sidecar.sh"
    environment_vars = [
      "EXORIG_SIDECAR_URL=${var.sidecar_download_url}",
    ]
  }

  post-processor "manifest" {
    output     = "manifest-linux-headless.json"
    strip_path = true
  }
}
