#!/usr/bin/env bash
# Builds build/docktor-40a9.apk without Gradle.
# Needs a JDK plus either the Android SDK (ANDROID_HOME) or Debian's packages:
#   apt install aapt apksigner zipalign dalvik-exchange android-sdk-platform-23
# Signing: KEYSTORE and KEYSTORE_PASS, otherwise a throwaway key is created in build/.
set -euo pipefail
cd "$(dirname "$0")/.."
sdk=${ANDROID_HOME:-/usr/lib/android-sdk}
bt=$(ls -d "$sdk"/build-tools/*/ 2>/dev/null | sort -V | tail -1 || true)
[ -n "$bt" ] && PATH="$bt:$PATH"
jar=${ANDROID_JAR:-$(ls "$sdk"/platforms/android-*/android.jar | sort -V | tail -1)}
b=build; rm -rf $b/classes $b/dex $b/assets; mkdir -p $b/classes $b/dex $b/assets
cp -r web/. $b/assets/
aapt package -f -0 arsc -M android/AndroidManifest.xml -S android/res -A $b/assets -I "$jar" -F $b/raw.apk
javac -nowarn -encoding UTF-8 --release 8 -classpath "$jar" -d $b/classes $(find android/java -name '*.java')
if command -v d8 >/dev/null; then d8 --release --min-api 26 --lib "$jar" --output $b/dex $(find $b/classes -name '*.class')
else dalvik-exchange --dex --min-sdk-version=26 --output=$b/dex/classes.dex $b/classes; fi
(cd $b/dex && zip -q ../raw.apk classes.dex)
zipalign -f 4 $b/raw.apk $b/docktor-40a9.apk
if [ -z "${KEYSTORE:-}" ]; then
  KEYSTORE=$b/throwaway.jks KEYSTORE_PASS=throwaway
  [ -f $KEYSTORE ] || keytool -genkeypair -keystore $KEYSTORE -storepass $KEYSTORE_PASS -alias docktor -keyalg RSA -keysize 2048 -validity 10000 -dname CN=Docktor 2>/dev/null
fi
apksigner sign --ks "$KEYSTORE" --ks-pass "pass:$KEYSTORE_PASS" --min-sdk-version 26 $b/docktor-40a9.apk
apksigner verify --min-sdk-version 26 $b/docktor-40a9.apk && ls -l $b/docktor-40a9.apk
