on run argv
    set sourcePath to item 1 of argv
    set outputPath to item 2 of argv
    set stagedName to item 3 of argv
    with timeout of 900 seconds
        tell application "/Applications/Microsoft Word.app"
            open file name POSIX file sourcePath read only true add to recent files false open and repair true
            set stagedDocument to document stagedName
            try
                save as stagedDocument file name outputPath file format format PDF
            on error messageText number errorNumber
                close stagedDocument saving no
                error messageText number errorNumber
            end try
            close stagedDocument saving no
        end tell
    end timeout
end run
