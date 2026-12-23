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
  default     = "g6.xlarge"
  description = "GPU instance type for driver installation and validation (e.g., g6.xlarge, g5.xlarge)"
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

variable "nvidia_driver_flavor" {
  type        = string
  default     = "grid"
  description = "NVIDIA driver flavor to install from AWS S3 bucket: 'grid' or 'gaming'"
}

variable "gui_username" {
  type        = string
  default     = "exorig-gui"
  description = "Local interactive desktop user account for Session 1 auto-login"
}

variable "gui_password" {
  type        = string
  sensitive   = true
  default     = "ChangeMe-BuildTime-Only!9"
  description = "Temporary local interactive user password (rotated at runtime by userdata/sidecar)"
}

variable "sidecar_download_url" {
  type        = string
  default     = ""
  description = "Optional HTTPS/S3 URL for pre-baking exorig-sidecar.exe into the image"
}

locals {
  timestamp = regex_replace(timestamp(), "[- TZ:]", "")
  ami_name  = "exorig-l1-windows-virtual-gui-${local.timestamp}"
}

source "amazon-ebs" "windows_virtual_gui" {
  region                      = var.aws_region
  profile                     = var.aws_profile
  instance_type               = var.instance_type
  vpc_id                      = var.vpc_id != "" ? var.vpc_id : null
  subnet_id                   = var.subnet_id != "" ? var.subnet_id : null
  ami_name                    = local.ami_name
  ami_description             = "ExoRig L1 Windows virtual-gui GPU workstation (NVIDIA, NICE DCV, Session 1, NVMe, exorig-sidecar)"
  encrypt_boot                = true
  kms_key_id                  = var.kms_key_id != "" ? var.kms_key_id : null
  imds_support                = "v2.0"
  associate_public_ip_address = true

  source_ami_filter {
    filters = {
      name                = "Windows_Server-2022-English-Full-Base-*"
      root-device-type    = "ebs"
      virtualization-type = "hvm"
    }
    most_recent = true
    owners      = ["amazon"]
  }

  launch_block_device_mappings {
    device_name           = "/dev/sda1"
    volume_size           = 120
    volume_type           = "gp3"
    encrypted             = true
    delete_on_termination = true
  }

  communicator   = "winrm"
  winrm_username = "Administrator"
  winrm_use_ssl  = true
  winrm_insecure = true
  winrm_timeout  = "20m"

  user_data_file = "${path.root}/scripts/windows/bootstrap-winrm.ps1"

  tags = {
    Name        = local.ami_name
    Project     = "exorig"
    Layer       = "L1"
    OsFamily    = "windows"
    DisplayMode = "virtual-gui"
    ManagedBy   = "packer"
  }

  run_tags = {
    Name      = "packer-builder-windows-virtual-gui"
    Project   = "exorig"
    Layer     = "L1"
    Role      = "image-builder"
    ManagedBy = "packer"
  }
}

build {
  name    = "exorig-windows-virtual-gui"
  sources = ["source.amazon-ebs.windows_virtual_gui"]

  provisioner "powershell" {
    script = "${path.root}/scripts/windows/install-gpu-driver.ps1"
    environment_vars = [
      "EXORIG_NVIDIA_FLAVOR=${var.nvidia_driver_flavor}",
    ]
  }

  provisioner "windows-restart" {
    restart_timeout = "15m"
  }

  provisioner "powershell" {
    script = "${path.root}/scripts/windows/install-dcv-server.ps1"
  }

  provisioner "powershell" {
    script = "${path.root}/scripts/windows/configure-session1.ps1"
    environment_vars = [
      "EXORIG_GUI_USERNAME=${var.gui_username}",
      "EXORIG_GUI_PASSWORD=${var.gui_password}",
    ]
  }

  provisioner "powershell" {
    script = "${path.root}/scripts/windows/harden-and-optimize.ps1"
  }

  provisioner "file" {
    source      = "${path.root}/scripts/windows/init-nvme-scratch.ps1"
    destination = "C:\\ProgramData\\ExoRig\\scripts\\init-nvme-scratch.ps1"
  }

  provisioner "powershell" {
    script = "${path.root}/scripts/windows/register-sidecar.ps1"
    environment_vars = [
      "EXORIG_GUI_USERNAME=${var.gui_username}",
      "EXORIG_GUI_PASSWORD=${var.gui_password}",
      "EXORIG_SIDECAR_URL=${var.sidecar_download_url}",
    ]
  }

  provisioner "windows-restart" {
    restart_timeout = "15m"
  }

  post-processor "manifest" {
    output     = "manifest-windows-virtual-gui.json"
    strip_path = true
  }
}
