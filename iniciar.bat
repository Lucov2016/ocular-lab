@echo off
title Ocular Lab - Servidor Local
echo Iniciando Ocular Lab em http://localhost:3000 ...
start "" "http://localhost:3000"
node "%~dp0server.js"
pause
