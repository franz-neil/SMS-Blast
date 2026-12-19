@echo off
title SMS Blast Gateway - grant permissions
echo ============================================================
echo  SMS Blast Gateway: grant SMS permissions over USB
echo ============================================================
echo.
set "ADB=%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe"
if not exist "%ADB%" (
  echo Could not find adb at:
  echo   %ADB%
  echo Open Android Studio ^> Settings ^> Languages ^& Frameworks ^> Android SDK ^> SDK Tools
  echo and install "Android SDK Platform-Tools", then run this again.
  goto end
)

echo Make sure the phone is plugged in by USB with USB debugging ON.
echo If the phone asks "Allow USB debugging?", tap ALLOW.
echo.
echo Waiting for the phone...
"%ADB%" wait-for-device
"%ADB%" devices
echo.

echo Checking that SMS Blast Gateway is installed...
"%ADB%" shell pm path com.smsblast.gateway | find "package:" >nul
if errorlevel 1 (
  echo SMS Blast Gateway is NOT installed on this phone. Install it first.
  goto end
)

echo Granting permissions...
"%ADB%" shell appops set com.smsblast.gateway ACCESS_RESTRICTED_SETTINGS allow
"%ADB%" shell pm grant com.smsblast.gateway android.permission.READ_SMS
"%ADB%" shell pm grant com.smsblast.gateway android.permission.SEND_SMS
"%ADB%" shell pm grant com.smsblast.gateway android.permission.READ_PHONE_STATE
"%ADB%" shell pm grant com.smsblast.gateway android.permission.READ_PHONE_NUMBERS
"%ADB%" shell pm grant com.smsblast.gateway android.permission.POST_NOTIFICATIONS 2>nul

echo Raising Android's limit of 30 texts per 30 minutes...
"%ADB%" shell settings put global sms_outgoing_check_max_count 5000
"%ADB%" shell settings put global sms_outgoing_check_interval_ms 60000

echo Turning off battery optimization for the app...
"%ADB%" shell dumpsys deviceidle whitelist +com.smsblast.gateway >nul

echo.
echo Permission check (should say granted=true):
"%ADB%" shell dumpsys package com.smsblast.gateway | findstr /C:"READ_SMS: granted" /C:"SEND_SMS: granted" /C:"READ_PHONE_STATE: granted"

echo.
echo Opening the app on the phone...
"%ADB%" shell am start -n com.smsblast.gateway/.MainActivity >nul

echo.
echo DONE. On the phone, check the Server URL is your website address
echo (for example https://sms-blast-sand.vercel.app, no /#/admin) and tap SAVE ^& START.
:end
echo.
pause
