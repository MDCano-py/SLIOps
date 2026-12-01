# PROPOSAL ONLY — do not terraform apply without Cyber approval.
# Vendor portal public surface for vendors.streamlinescada.com

terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

variable "project" { default = "sliops-vendor-portal" }
variable "domain" { default = "vendors.streamlinescada.com" }

# --- Static origin (private) ---
resource "aws_s3_bucket" "static" {
  bucket = "${var.project}-static"
}

resource "aws_s3_bucket_public_access_block" "static" {
  bucket                  = aws_s3_bucket.static.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_cloudfront_origin_access_control" "static" {
  name                              = "${var.project}-oac"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# --- Quarantine uploads ---
resource "aws_s3_bucket" "quarantine" {
  bucket = "${var.project}-quarantine"
}

resource "aws_s3_bucket_public_access_block" "quarantine" {
  bucket                  = aws_s3_bucket.quarantine.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_kms_key" "vendor" {
  description             = "Vendor portal SSE"
  deletion_window_in_days = 30
  enable_key_rotation     = true
}

# --- Temporary external state ---
resource "aws_dynamodb_table" "vendor_temp" {
  name         = "${var.project}-temp"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }
  attribute {
    name = "sk"
    type = "S"
  }

  ttl {
    attribute_name = "expires_at"
    enabled        = true
  }

  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.vendor.arn
  }
}

# --- Bridge queues ---
resource "aws_sqs_queue" "inbound_dlq" {
  name              = "${var.project}-inbound-dlq"
  kms_master_key_id = aws_kms_key.vendor.id
}

resource "aws_sqs_queue" "inbound" {
  name                       = "${var.project}-inbound"
  visibility_timeout_seconds = 120
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.inbound_dlq.arn
    maxReceiveCount     = 5
  })
  kms_master_key_id = aws_kms_key.vendor.id
}

resource "aws_sqs_queue" "outbound_dlq" {
  name              = "${var.project}-outbound-dlq"
  kms_master_key_id = aws_kms_key.vendor.id
}

resource "aws_sqs_queue" "outbound" {
  name = "${var.project}-outbound"
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.outbound_dlq.arn
    maxReceiveCount     = 5
  })
  kms_master_key_id = aws_kms_key.vendor.id
}

# --- Public Lambda (allowlisted vendor API only) ---
resource "aws_iam_role" "lambda" {
  name = "${var.project}-lambda"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

# Scoped: DynamoDB temp table, SQS send inbound, S3 put quarantine.
# Deny: EC2, RDS, Secrets for legal private keys, MaintainX credentials.
resource "aws_iam_role_policy" "lambda_scoped" {
  name = "${var.project}-lambda-scoped"
  role = aws_iam_role.lambda.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "TempState"
        Effect = "Allow"
        Action = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query"]
        Resource = [aws_dynamodb_table.vendor_temp.arn]
      },
      {
        Sid      = "BridgeSend"
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = [aws_sqs_queue.inbound.arn]
      },
      {
        Sid      = "QuarantinePut"
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = ["${aws_s3_bucket.quarantine.arn}/vendor-quarantine/*"]
      },
      {
        Sid      = "DenyDataPlane"
        Effect   = "Deny"
        Action   = ["ec2:*", "rds:*", "ssm:StartSession"]
        Resource = ["*"]
      }
    ]
  })
}

resource "aws_apigatewayv2_api" "http" {
  name          = "${var.project}-http"
  protocol_type = "HTTP"
  cors_configuration {
    allow_origins = ["https://${var.domain}"]
    allow_methods = ["GET", "POST", "OPTIONS"]
    allow_headers = ["content-type", "cookie"]
    max_age       = 600
  }
}

# CloudFront + WAF association belongs on the distribution (not a mismatched ALB/REST API).
# ACM certificate for var.domain must be provisioned in us-east-1 before distribution create.
# Private WOS worker (existing EC2 role) consumes inbound SQS and publishes outbound —
# that worker retains Postgres access and legal signing keys.

output "notes" {
  value = "Apply only after Cyber approval. Keep VENDOR_UPLOAD_ENABLED and legal signing disabled until SES/security prerequisites clear."
}
