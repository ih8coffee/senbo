@echo off
call npm install-scripts approve koffi node-av zeromq
call npm rebuild koffi node-av zeromq
