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
  description = "Target AWS region for the L4 Godot + Blender Windows AMI overlay"
}

variable "aws_profile" {
  type        = string
  default     = "exorig"
  description = "AWS CLI profile used to build the L4 overlay image"
}

variable "instance_type" {
  type        = string
  default     = "g6.xlarge"
  description = "GPU instance type (L4) used for building and validating the overlay"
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

variable "base_ami_name_filter" {
  type        = string
  default     = "exorig-*windows-virtual-gui-*"
  description = "Name filter matching the L1 Windows virtual-gui base AMI (e.g. exorig-windows-virtual-gui-* or exorig-l1-windows-virtual-gui-*)"
}

variable "base_ami_owner" {
  type        = string
  default     = "self"
  description = "AWS account ID or 'self' owning the L1 base AMI"
}

variable "godot_version" {
  type        = string
  default     = "4.8-stable"
  description = "Godot Engine release tag to install"
}

variable "godot_download_url" {
  type        = string
  default     = "https://github.com/godotengine/godot/releases/download/4.8-stable/Godot_v4.8-stable_win64.exe.zip"
  description = "Download URL for Godot 4.8 Windows x64 archive (override with internal mirror/S3 presigned URL if desired)"
}

variable "godot_sha256" {
  type        = string
  default     = ""
  description = "Optional expected SHA-256 checksum for the Godot archive"
}

variable "blender_version" {
  type        = string
  default     = "5.2.0"
  description = "Blender version to install"
}

variable "blender_download_url" {
  type        = string
  default     = "https://download.blender.org/release/Blender5.2/blender-5.2.0-windows-x64.zip"
  description = "Download URL for Blender 5.2 Windows x64 portable zip"
}

variable "blender_sha256" {
  type        = string
  default     = ""
  description = "Optional expected SHA-256 checksum for the Blender archive"
}

variable "python_version" {
  type        = string
  default     = "3.12.9"
  description = "Python 3.12 version to install"
}

variable "python_download_url" {
  type        = string
  default     = "https://www.python.org/ftp/python/3.12.9/python-3.12.9-amd64.exe"
  description = "Download URL for Python 3.12 Windows x64 installer"
}

variable "ffmpeg_download_url" {
  type        = string
  default     = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
  description = "Download URL for Windows ffmpeg + ffprobe build archive"
}

locals {
  timestamp = regex_replace(timestamp(), "[- TZ:]", "")
  ami_name  = "exorig-l4-godot-blender-win-${local.timestamp}"
}

source "amazon-ebs" "godot_blender_win" {
  region                      = var.aws_region
  profile                     = var.aws_profile
  instance_type               = var.instance_type
  vpc_id                      = var.vpc_id != "" ? var.vpc_id : null
  subnet_id                   = var.subnet_id != "" ? var.subnet_id : null
  ami_name                    = local.ami_name
  ami_description             = "ExoRig L4 Environment Pack: Godot ${var.godot_version} + Blender ${var.blender_version} + Python ${var.python_version} + ffmpeg on L1 Windows virtual-gui"
  encrypt_boot                = true
  kms_key_id                  = var.kms_key_id != "" ? var.kms_key_id : null
  imds_support                = "v2.0"
  associate_public_ip_address = true

  source_ami_filter {
    filters = {
      name                = var.base_ami_name_filter
      root-device-type    = "ebs"
      virtualization-type = "hvm"
      "tag:Project"       = "exorig"
      "tag:Layer"         = "L1"
      "tag:OsFamily"      = "windows"
      "tag:DisplayMode"   = "virtual-gui"
    }
    most_recent = true
    owners      = [var.base_ami_owner]
  }

  launch_block_device_mappings {
    device_name           = "/dev/sda1"
    volume_size           = 150
    volume_type           = "gp3"
    encrypted             = true
    delete_on_termination = true
  }

  communicator   = "winrm"
  winrm_username = "Administrator"
  winrm_use_ssl  = true
  winrm_insecure = true
  winrm_timeout  = "20m"

  tags = {
    Name           = local.ami_name
    Project        = "exorig"
    Layer          = "L4"
    PackId         = "env-godot-blender-win"
    OsFamily       = "windows"
    DisplayMode    = "virtual-gui"
    GodotVersion   = var.godot_version
    BlenderVersion = var.blender_version
    PythonVersion  = var.python_version
    ManagedBy      = "packer"
  }

  run_tags = {
    Name      = "packer-builder-l4-godot-blender-win"
    Project   = "exorig"
    Layer     = "L4"
    PackId    = "env-godot-blender-win"
    Role      = "image-builder"
    ManagedBy = "packer"
  }
}

build {
  name    = "exorig-l4-godot-blender-win"
  sources = ["source.amazon-ebs.godot_blender_win"]

  provisioner "powershell" {
    inline = [
      "New-Item -ItemType Directory -Path 'C:\\ProgramData\\ExoRig\\packs\\env-godot-blender-win\\scripts' -Force | Out-Null"
    ]
  }

  provisioner "file" {
    source      = "${path.root}/pack.json"
    destination = "C:\\ProgramData\\ExoRig\\packs\\env-godot-blender-win\\pack.json"
  }

  provisioner "file" {
    source      = "${path.root}/scripts/verify-pack.ps1"
    destination = "C:\\ProgramData\\ExoRig\\packs\\env-godot-blender-win\\scripts\\verify-pack.ps1"
  }

  provisioner "powershell" {
    script = "${path.root}/scripts/install-toolchain.ps1"
    environment_vars = [
      "EXORIG_GODOT_VERSION=${var.godot_version}",
      "EXORIG_GODOT_URL=${var.godot_download_url}",
      "EXORIG_GODOT_SHA256=${var.godot_sha256}",
      "EXORIG_BLENDER_VERSION=${var.blender_version}",
      "EXORIG_BLENDER_URL=${var.blender_download_url}",
      "EXORIG_BLENDER_SHA256=${var.blender_sha256}",
      "EXORIG_PYTHON_VERSION=${var.python_version}",
      "EXORIG_PYTHON_URL=${var.python_download_url}",
      "EXORIG_FFMPEG_URL=${var.ffmpeg_download_url}",
    ]
  }

  # Build-time headless/CLI verification (Session 1 GUI smoke check runs after boot via L1 exec session="gui")
  provisioner "powershell" {
    inline = [
      "powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'C:\\ProgramData\\ExoRig\\packs\\env-godot-blender-win\\scripts\\verify-pack.ps1' -AllowSession0BuildCheck"
    ]
  }

  provisioner "windows-restart" {
    restart_timeout = "15m"
  }

  post-processor "manifest" {
    output     = "manifest-godot-blender-win.json"
    strip_path = true
  }
}
