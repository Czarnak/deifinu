# Unified API reference

Use this reference with the [JavaScript editor](scripts.md). Each entry describes one
operation or property in Deifinu's local declarations. For example, `Tags("Run")` creates
a tag handle. Look up `Tag.Read` for the call on that handle. In a signature, `T` stands
for the tag's value type and `?` marks an optional argument.

Look up `Event.KeyDown`, for example, for the arguments available in a keyboard handler.
The [object’s event list](screen-editor.md#assign-an-event-to-an-object) determines which
handlers you can assign. [Faceplate events](scripts.md#faceplate-events) can add parameters
from the exact captured declaration.

The editor targets Unified PC Runtime V21.1. The source version beside a member identifies
the Siemens documentation used for that entry. It cannot establish the installed Runtime
build or availability on a particular panel. Some operations also require a screen context,
permissions or a specific object type. Simulator coverage is reported separately.

The installed and Web guides include the entries from the editor's declarations. You can
read them offline once the page is available. The optional Siemens links require a connection.
