on run argv
    set sourcePath to item 1 of argv
    set outputPath to item 2 of argv
    set stagedName to item 3 of argv
    with timeout of 900 seconds
        tell application "/Applications/Microsoft PowerPoint.app"
            open POSIX file sourcePath
            set stagedDeck to presentation stagedName
            try
                save stagedDeck in POSIX file outputPath as save as PDF
            on error messageText number errorNumber
                close stagedDeck saving no
                error messageText number errorNumber
            end try
            close stagedDeck saving no
        end tell
    end timeout
end run
