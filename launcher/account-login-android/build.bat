@echo off
rem Muse 账号登录器（安卓版）构建脚本（Windows）
rem 用法: build.bat [--release]
rem 前置: JDK 17 + Android SDK（ANDROID_HOME / ANDROID_SDK_ROOT / local.properties）
rem 没有 gradle 时自动下载 Gradle 8.7 到 .gradle-dist\
setlocal
cd /d "%~dp0"

set TASK=assembleDebug
set APK=app\build\outputs\apk\debug\app-debug.apk
if "%~1"=="--release" (
  set TASK=assembleRelease
  set APK=app\build\outputs\apk\release\app-release.apk
)

where java >nul 2>nul
if errorlevel 1 (
  if not defined JAVA_HOME (
    echo [x] 没找到 JDK 17。装 Android Studio（自带 JBR）或 Temurin 17 后设 JAVA_HOME。
    exit /b 1
  )
)

if not defined ANDROID_HOME if defined ANDROID_SDK_ROOT set ANDROID_HOME=%ANDROID_SDK_ROOT%
if not defined ANDROID_HOME if exist "%LOCALAPPDATA%\Android\Sdk" set ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk
if not defined ANDROID_HOME (
  echo [x] 没找到 Android SDK。装 Android Studio 后设 ANDROID_HOME=%%LOCALAPPDATA%%\Android\Sdk，
  echo     并在 SDK Manager 装 Android SDK Platform 34 + Build-Tools 34。
  exit /b 1
)
set ANDROID_SDK_ROOT=%ANDROID_HOME%
echo Android SDK: %ANDROID_HOME%

set GRADLE=
if exist gradle\wrapper\gradle-wrapper.jar if exist gradlew.bat set GRADLE=gradlew.bat
if not defined GRADLE (
  where gradle >nul 2>nul
  if not errorlevel 1 set GRADLE=gradle
)
if not defined GRADLE (
  if not exist .gradle-dist\gradle-8.7\bin\gradle.bat (
    echo 下载 Gradle 8.7 到 .gradle-dist\ ...
    if not exist .gradle-dist mkdir .gradle-dist
    powershell -NoProfile -Command "Invoke-WebRequest -Uri https://services.gradle.org/distributions/gradle-8.7-bin.zip -OutFile .gradle-dist\gradle-8.7-bin.zip; Expand-Archive -Force .gradle-dist\gradle-8.7-bin.zip .gradle-dist"
    if errorlevel 1 (
      echo [x] Gradle 下载失败，检查网络或手动装 Gradle 8.7+。
      exit /b 1
    )
  )
  set GRADLE=.gradle-dist\gradle-8.7\bin\gradle.bat
)

echo Gradle: %GRADLE% %TASK%
call "%GRADLE%" %TASK% --console=plain
if errorlevel 1 exit /b 1

if exist "%APK%" (
  echo [ok] APK: %CD%\%APK%
  echo 安装: adb install -r "%APK%"，或把 APK 发到手机点开安装（需允许未知来源）。
) else (
  echo [x] 没找到 %APK%（release 未签名时为 app-release-unsigned.apk，见 README）
  exit /b 1
)
endlocal
