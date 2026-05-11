#!/bin/bash
# test-cs.sh — sanity-test for CloudShell-oppsettet.
# Verifiserer at du har lastet scriptet, det kjører, og AWS CLI fungerer.

NOW=$(TZ='Europe/Oslo' date '+%H:%M:%S')
DATE=$(TZ='Europe/Oslo' date '+%A %-d. %B %Y')
WHO=$(aws sts get-caller-identity --query 'Arn' --output text 2>/dev/null)

echo ""
echo "✅  Klokken er $NOW"
echo "    $DATE"
echo ""
echo "Du er logget inn som: $WHO"
echo "Region: ${AWS_REGION:-${AWS_DEFAULT_REGION:-(ikke satt)}}"
echo ""
