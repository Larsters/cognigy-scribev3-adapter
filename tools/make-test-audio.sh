#!/bin/sh
# Creates two 8 kHz mono LINEAR16 test files in test-audio/ (macOS `say` + ffmpeg).
# On Linux/Windows, record any short clip and convert it with the ffmpeg line below.
set -e
mkdir -p test-audio
say -o test-audio/clean.aiff "Hi. My car broke down on the motorway and I need a tow truck, please."
say -o test-audio/hesitant.aiff "My policy number is, um, let me check. [[slnc 1500]] It's 4 5 7."
for f in clean hesitant; do
  ffmpeg -loglevel error -y -i test-audio/$f.aiff -ac 1 -ar 8000 -f s16le test-audio/$f.raw
  rm test-audio/$f.aiff
done
echo "created test-audio/clean.raw and test-audio/hesitant.raw"
echo "run: npm test -- test-audio/hesitant.raw"
