@echo off
setlocal EnableExtensions EnableDelayedExpansion
title SMS Blast Gateway - install and set up phones
echo ================================================================
echo   SMS Blast Gateway: install / update the app and turn on
echo   every permission it needs, on all connected phones.
echo ================================================================
echo.

set "PKG=com.smsblast.gateway"
set "ADB=%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe"
if not exist "%ADB%" (
  echo Could not find adb at:
  echo   %ADB%
  echo In Android Studio: Settings ^> Languages ^& Frameworks ^> Android SDK ^> SDK Tools,
  echo tick "Android SDK Platform-Tools", click Apply, then run this again.
  goto end
)

rem --- Which APK: one next to this script wins, otherwise the latest Android Studio build ---
set "APK=%~dp0app-debug.apk"
if not exist "%APK%" set "APK=%USERPROFILE%\Desktop\FRANZ\mich\sms-blast\sms-blast\android\app\build\outputs\apk\debug\app-debug.apk"
if not exist "%APK%" (
  echo Could not find app-debug.apk. Build it in Android Studio first
  echo ^(Build ^> Generate App Bundles or APKs ^> Generate APKs^), or put app-debug.apk next to this script.
  goto end
)
echo App file: %APK%
echo.

echo How is the phone connected?
echo   1 = USB cable ^(USB debugging ON^)
echo   2 = Wi-Fi ^(Wireless debugging, same Wi-Fi as this PC, no cable^)
choice /c 12 /n /m "Press 1 or 2: "
if errorlevel 2 goto wifi
goto usb

:wifi
echo.
echo On the phone: Settings ^> Developer options ^> Wireless debugging ^> turn ON.
echo If this PC was paired before, just press Enter at the next question.
echo Otherwise tap "Pair device with pairing code" on the phone.
set "PAIR="
set /p "PAIR=IP address:port shown under the PAIRING CODE (e.g. 192.168.1.20:37099), or Enter to skip: "
if not "%PAIR%"=="" (
  echo Type the 6-digit pairing code from the phone when asked.
  "%ADB%" pair %PAIR%
)
set "CONN="
set /p "CONN=IP address:port shown at the top of the Wireless debugging screen (e.g. 192.168.1.20:41235): "
if "%CONN%"=="" ( echo No address entered. & goto end )
"%ADB%" connect %CONN%
goto setup

:usb
echo.
echo Plug in the phone^(s^). If a phone asks "Allow USB debugging?", tick Always allow and tap ALLOW.

:setup
echo Waiting for a phone...
"%ADB%" start-server >nul 2>&1
"%ADB%" wait-for-device
set COUNT=0
for /f "skip=1 tokens=1,2" %%a in ('call "%ADB%" devices') do (
  if "%%b"=="device" ( set /a COUNT+=1 & call :setupone %%a )
  if "%%b"=="unauthorized" echo Phone %%a: tap ALLOW on the "Allow USB debugging?" prompt, then run this again.
)
echo.
if %COUNT%==0 echo No ready phone found.
if not %COUNT%==0 echo Finished %COUNT% phone^(s^).
goto end

:setupone
set "S=%~1"
echo.
echo ----------------------------------------------------------------
echo  Phone %S%
echo ----------------------------------------------------------------
echo Installing / updating the app ^(if the phone shows a Play Protect prompt, tap "Install anyway"^)...
"%ADB%" -s %S% install -r -g "%APK%"
if errorlevel 1 (
  echo.
  echo  Install failed on %S%.
  echo  If it says INSTALL_FAILED_UPDATE_INCOMPATIBLE, the app on the phone was built on another PC:
  echo  uninstall SMS Blast Gateway on the phone, then run this again.
  goto :eof
)
echo Turning on permissions...
"%ADB%" -s %S% shell appops set %PKG% ACCESS_RESTRICTED_SETTINGS allow >nul 2>&1
for %%p in (READ_SMS SEND_SMS READ_PHONE_STATE READ_PHONE_NUMBERS POST_NOTIFICATIONS) do (
  "%ADB%" -s %S% shell pm grant %PKG% android.permission.%%p >nul 2>&1
)
echo Allowing it to run in the background...
"%ADB%" -s %S% shell dumpsys deviceidle whitelist +%PKG% >nul 2>&1
"%ADB%" -s %S% shell cmd appops set %PKG% RUN_IN_BACKGROUND allow >nul 2>&1
"%ADB%" -s %S% shell cmd appops set %PKG% RUN_ANY_IN_BACKGROUND allow >nul 2>&1
echo Raising Android's limit of 30 texts per 30 minutes...
"%ADB%" -s %S% shell settings put global sms_outgoing_check_max_count 5000
"%ADB%" -s %S% shell settings put global sms_outgoing_check_interval_ms 60000
echo Check ^(each should say granted=true^):
"%ADB%" -s %S% shell dumpsys package %PKG% | findstr /C:"READ_SMS: granted" /C:"SEND_SMS: granted" /C:"READ_PHONE_STATE: granted"
echo Opening the app...
"%ADB%" -s %S% shell am start -n %PKG%/.MainActivity >nul 2>&1
echo Done with %S%.
goto :eof

:end
echo.
echo On each phone: enter the Server URL and token ^(first time only^), tap SAVE ^& START,
echo and on vivo / Oppo / Xiaomi also tap "Open" next to Auto-start in the app's checklist.
echo.
pause
