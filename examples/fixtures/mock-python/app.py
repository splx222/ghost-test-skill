import os
import sys

print("GHOST_TEST_ACTIVE=" + os.environ.get("GHOST_TEST_ACTIVE", ""))
print("SDL_AUDIODRIVER=" + os.environ.get("SDL_AUDIODRIVER", ""))
print("QT_QPA_PLATFORM=" + os.environ.get("QT_QPA_PLATFORM", ""))
sys.exit(0)
