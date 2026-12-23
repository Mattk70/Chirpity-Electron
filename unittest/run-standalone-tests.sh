#!/bin/bash
# Test runner for standalone tests
# These tests don't require Playwright installation and use Node.js built-in modules

echo "======================================"
echo "Running Standalone Test Suite"
echo "======================================"
echo ""

# Colors
GREEN='\033[0;32m'
RED='\033[0;31m'
CYAN='\033[0;36m'
NC='\033[0m' # No Color

total_passed=0
total_failed=0

# Run I18n tests
echo -e "${CYAN}Running I18n JSON Tests...${NC}"
if node unittest/i18n-standalone.test.js; then
    echo -e "${GREEN}I18n tests PASSED${NC}"
    total_passed=$((total_passed + 1))
else
    echo -e "${RED}I18n tests FAILED${NC}"
    total_failed=$((total_failed + 1))
fi

echo ""
echo "======================================"
echo ""

# Run HTML tests
echo -e "${CYAN}Running HTML Tests...${NC}"
if node unittest/html-standalone.test.js; then
    echo -e "${GREEN}HTML tests PASSED${NC}"
    total_passed=$((total_passed + 1))
else
    echo -e "${RED}HTML tests FAILED${NC}"
    total_failed=$((total_failed + 1))
fi

# Run Worker tests
echo -e "${CYAN}Running Worker Tests...${NC}"
if node unittest/worker.test.js; then
    echo -e "${GREEN}Worker tests PASSED${NC}"
    total_passed=$((total_passed + 1))
else
    echo -e "${RED}Worker tests FAILED${NC}"
    total_failed=$((total_failed + 1))
fi

echo -e "${CYAN}Running Stream Tests...${NC}"
if node unittest/streams.test.js; then
    echo -e "${GREEN}Stream tests PASSED${NC}"
    total_passed=$((total_passed + 1))
else
    echo -e "${RED}Stream tests FAILED${NC}"
    total_failed=$((total_failed + 1))
fi

echo -e "${CYAN}Running Metadata Tests...${NC}"
if node unittest/metadata-standalone.test.js; then
    echo -e "${GREEN}Metadata tests PASSED${NC}"
    total_passed=$((total_passed + 1))
else
    echo -e "${RED}Metadata tests FAILED${NC}"
    total_failed=$((total_failed + 1))
fi

echo -e "${CYAN}Running Model Cache Tests...${NC}"
if node unittest/model-cache.test.js; then
    echo -e "${GREEN}Model cache tests PASSED${NC}"
    total_passed=$((total_passed + 1))
else
    echo -e "${RED}Model cache tests FAILED${NC}"
    total_failed=$((total_failed + 1))
fi

echo -e "${CYAN}Running Image Cache Tests...${NC}"
if node unittest/image-cache.test.js; then
    echo -e "${GREEN}Image cache tests PASSED${NC}"
    total_passed=$((total_passed + 1))
else
    echo -e "${RED}Image cache tests FAILED${NC}"
    total_failed=$((total_failed + 1))
fi

echo -e "${CYAN}Running Config Migration Tests...${NC}"
if node unittest/config-migration.test.js; then
    echo -e "${GREEN}Config migration tests PASSED${NC}"
    total_passed=$((total_passed + 1))
else
    echo -e "${RED}Config migration tests FAILED${NC}"
    total_failed=$((total_failed + 1))
fi

echo -e "${CYAN}Running Install Info Tests...${NC}"
if node unittest/install-info.test.js; then
    echo -e "${GREEN}Install info tests PASSED${NC}"
    total_passed=$((total_passed + 1))
else
    echo -e "${RED}Install info tests FAILED${NC}"
    total_failed=$((total_failed + 1))
fi

echo -e "${CYAN}Running Membership Identity Tests...${NC}"
if node unittest/member-identity.test.js; then
    echo -e "${GREEN}Membership identity tests PASSED${NC}"
    total_passed=$((total_passed + 1))
else
    echo -e "${RED}Membership identity tests FAILED${NC}"
    total_failed=$((total_failed + 1))
fi

echo ""
echo "======================================"
echo "Overall Test Suite Results"
echo "======================================"
echo "Test Suites Passed: ${total_passed}"
echo "Test Suites Failed: ${total_failed}"
echo ""

if [ $total_failed -eq 0 ]; then
    echo -e "${GREEN}All test suites passed!${NC}"
    exit 0
else
    echo -e "${RED}Some test suites failed!${NC}"
    exit 1
fi